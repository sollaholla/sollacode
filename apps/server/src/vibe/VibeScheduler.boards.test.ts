// @effect-diagnostics nodeBuiltinImport:off - The worktree test builds a throwaway git repository in a temp directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  DEFAULT_SERVER_SETTINGS,
  isVibeDeployThreadId,
  NonNegativeInt,
  ProjectId,
  MessageId,
  VibeReleaseId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  VIBE_DEPLOY_THREAD_ID_PREFIX,
  VIBE_DEPLOY_THREAD_TITLE,
  VIBE_RELEASE_THREAD_ID_PREFIX,
  VibeItemId,
  VibeNoteId,
  type ModelSelection,
  type OrchestrationCommand,
  type UploadChatImageAttachment,
  type VibeDeployWorkflowFile,
  type VibeTag,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ServerSettingsService } from "../serverSettings.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { VibeStore, type VibeItemRecord } from "../persistence/Services/VibeStore.ts";
import { vibeReviewWorktreePath } from "./vibeGit.ts";
import { makeInitialReleaseRecord, VIBE_PROMPT_START_STALL_MS, VibeBoards } from "./VibeBoards.ts";
import {
  VIBE_MAX_SHARED_RECOVERY_ATTEMPTS,
  VIBE_RESTART_RESUME_GRACE_MS,
  VibeScheduler,
} from "./VibeScheduler.ts";
import {
  archiveThread,
  drainSettled,
  getItem,
  gitOutput,
  gradeAndSettle,
  handInAndOpenReview,
  lastTurnStart,
  makeLayer,
  makeRepository,
  mockupUpload,
  model,
  needsYou,
  newWorld,
  passingGrades,
  projectId,
  resumeBuilderChat,
  runGit,
  setUp,
  settleTurn,
  startItem,
  turnStarts,
  withReviewerEditRepo,
} from "./VibeScheduler.test-fixture.ts";

describe("VibeBoards", () => {
  it.effect("reorders the queue and refuses to move items that are not queued", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      yield* boards.updateBoard({ projectId, status: "paused" });
      const a = yield* boards.createItem({ projectId, title: "A", description: "" });
      const b = yield* boards.createItem({ projectId, title: "B", description: "" });
      const c = yield* boards.createItem({ projectId, title: "C", description: "" });
      yield* boards.moveItem({ itemId: c.itemId, beforeItemId: a.itemId });
      yield* boards.moveItem({ itemId: a.itemId, beforeItemId: null });
      const store = yield* VibeStore;
      const order = (yield* store.listItems(projectId)).map((item) => item.title);
      assert.deepStrictEqual(order, ["C", "B", "A"]);

      yield* needsYou(b.itemId, {
        attention: { kind: "stopped", message: "Stopped.", at: "2026-06-01T12:00:00.000Z" },
      });
      const refused = yield* boards
        .moveItem({ itemId: b.itemId, beforeItemId: null })
        .pipe(Effect.flip);
      assert.strictEqual(refused._tag, "VibeInvalidRequestError");
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("refuses to edit or delete an item while an agent holds it", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const item = yield* startItem(world);
      const edit = yield* boards
        .updateItem({ itemId: item.itemId, title: "Renamed" })
        .pipe(Effect.flip);
      assert.strictEqual(edit._tag, "VibeInvalidRequestError");
      const removal = yield* boards.deleteItem(item.itemId).pipe(Effect.flip);
      assert.strictEqual(removal._tag, "VibeInvalidRequestError");
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("keeps a saved retry when its follow-up cleanup crashes", () => {
    const world = newWorld();
    const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-retry-followup-"));
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const { itemId } = yield* boards.createItem({ projectId, title: "Retry", description: "" });
      // A leftover review checkout makes Retry's post-commit cleanup run git.
      const worktreePath = NodePath.join(scratch, "wt-retry");
      const reviewPath = vibeReviewWorktreePath(worktreePath, itemId);
      assert.ok(reviewPath);
      NodeFS.mkdirSync(reviewPath, { recursive: true });
      yield* needsYou(itemId, {
        workspaceKind: "worktree",
        worktreePath,
        repositoryRoot: scratch,
        attention: { kind: "stopped", message: "Stopped.", at: "2026-06-01T12:00:00.000Z" },
      });
      let cleanupCrashes = 0;
      world.onGitExecute = ({ args }) =>
        args[0] === "worktree" && args[1] === "list"
          ? Effect.suspend(() => {
              cleanupCrashes++;
              return Effect.die(new Error("review worktree cleanup crashed"));
            })
          : Effect.void;
      const retried = yield* boards.retryItem(itemId, "front");
      world.onGitExecute = undefined;
      assert.strictEqual(cleanupCrashes, 1);
      const saved = yield* getItem(itemId);
      assert.strictEqual(saved.status, "queued");
      assert.isNull(saved.attention);
      assert.strictEqual(retried.itemId, itemId);
      assert.strictEqual(retried.status, saved.status);
      assert.strictEqual(retried.position, saved.position);
      assert.strictEqual(retried.updatedAt, saved.updatedAt);
      assert.isNull(retried.attention);
    }).pipe(
      Effect.provide(makeLayer(world)),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true }))),
    );
  });

  it.effect("keeps a saved retry when its note cannot be written", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const sql = yield* SqlClient.SqlClient;
      const { itemId } = yield* boards.createItem({ projectId, title: "Retry", description: "" });
      yield* needsYou(itemId, {
        attention: { kind: "stopped", message: "Stopped.", at: "2026-06-01T12:00:00.000Z" },
      });
      const countNotes = sql<{ readonly n: number }>`
        SELECT COUNT(*) AS n FROM vibe_item_notes WHERE item_id = ${itemId}
      `.pipe(Effect.map(([row]) => row?.n ?? 0));
      const notesBefore = yield* countNotes;
      yield* sql`CREATE TRIGGER reject_note BEFORE INSERT ON vibe_item_notes
        BEGIN SELECT RAISE(ABORT, 'note write failed'); END`;
      const retried = yield* boards.retryItem(itemId, "front");
      assert.strictEqual(yield* countNotes, notesBefore);
      const saved = yield* getItem(itemId);
      assert.strictEqual(saved.status, "queued");
      assert.isNull(saved.attention);
      assert.strictEqual(retried.status, saved.status);
      assert.strictEqual(retried.updatedAt, saved.updatedAt);

      // The same retry writes its note once notes can be saved, so the refused
      // write above really ran after the save.
      yield* sql`DROP TRIGGER reject_note`;
      yield* needsYou(itemId, {
        attention: { kind: "stopped", message: "Stopped.", at: "2026-06-01T12:00:00.000Z" },
      });
      yield* boards.retryItem(itemId, "front");
      assert.strictEqual(yield* countNotes, notesBefore + 1);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("retries a blocked merge without going back to the queue", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const item = yield* startItem(world);
      yield* needsYou(item.itemId, {
        attention: {
          kind: "merge-blocked",
          message: "The base branch has uncommitted changes.",
          at: "2026-06-01T12:00:00.000Z",
        },
      });
      const retried = yield* boards.retryItem(item.itemId, "front");
      assert.strictEqual(retried.status, "merging");
      assert.strictEqual(retried.attention, null);

      // Retrying a Release Agent failure also returns directly to merging with fresh release state.
      yield* needsYou(item.itemId, {
        releaseApprovedAt: "2026-06-01T11:55:00.000Z",
        releaseThreadId: ThreadId.make(`${VIBE_RELEASE_THREAD_ID_PREFIX}${projectId}`),
        releaseDecision: null,
        releasePromptAttempts: 2,
        attention: {
          kind: "dispatch-failed",
          message: "Release Agent chat failed to start: Thread unavailable.",
          at: "2026-06-01T12:05:00.000Z",
        },
      });
      const retriedRelease = yield* boards.retryItem(item.itemId, "front");
      assert.strictEqual(retriedRelease.status, "merging");
      assert.strictEqual(retriedRelease.releaseThreadId, null);
      assert.strictEqual(retriedRelease.attention, null);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("starts a new chat only when the old one is gone or never opened", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const item = yield* startItem(world);
      const at = "2026-06-01T12:00:00.000Z";

      yield* needsYou(item.itemId, { attention: { kind: "chat-deleted", message: "Gone.", at } });
      assert.strictEqual((yield* boards.retryItem(item.itemId, "front")).workerThreadId, null);

      // A failed setup after the first prompt keeps its chat.
      yield* needsYou(item.itemId, {
        workerThreadId: item.workerThreadId,
        attention: { kind: "setup-failed", message: "No model.", at },
      });
      assert.strictEqual(
        (yield* boards.retryItem(item.itemId, "end")).workerThreadId,
        item.workerThreadId,
      );

      // A deleted reviewer chat is the reviewer's fault: the worker keeps its chat.
      yield* needsYou(item.itemId, {
        workerThreadId: item.workerThreadId,
        attention: { kind: "review-not-submitted", message: "Reviewer gone.", at },
      });
      const afterReviewer = yield* boards.retryItem(item.itemId, "front");
      assert.strictEqual(afterReviewer.workerThreadId, item.workerThreadId);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect(
    "reports selected dashboard providers when idle and only current role threads during work",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const reviewer = { ...model, instanceId: ProviderInstanceId.make("second") };
        yield* boards.updateBoard({
          projectId,
          modelSelection: model,
          reviewerModelSelection: reviewer,
          releaseModelSelection: reviewer,
        });
        const usage = Effect.map(boards.overview, (overview) => overview.boards[0]?.providerUsage);
        assert.deepStrictEqual(yield* usage, {
          source: "selected",
          instanceIds: [model.instanceId, reviewer.instanceId],
          useProjectDefault: false,
        });
        const item = yield* startItem(world);
        assert.deepStrictEqual(yield* usage, {
          source: "active",
          threadIds: [item.workerThreadId!],
        });
        const review = yield* handInAndOpenReview(world, item.itemId);
        assert.deepStrictEqual(yield* usage, {
          source: "active",
          threadIds: [review.reviewerThreadId],
        });
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect("summarizes every board for the overview", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      yield* startItem(world, "Running item");
      yield* boards.createItem({ projectId, title: "Waiting item", description: "" });
      const overview = yield* boards.overview;
      assert.strictEqual(overview.boards.length, 1);
      const summary = overview.boards[0];
      assert.ok(summary);
      assert.deepStrictEqual(summary.counts, {
        queued: 1,
        working: 1,
        reviewing: 0,
        merging: 0,
        done: 0,
        needsYou: 0,
      });
      assert.strictEqual(summary.activeDeployCount, 0);
      assert.deepStrictEqual(summary.activeTitles, ["Running item"]);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect(
    "separates merging from reviewing, excludes shipped worktree items from done, and counts active deploys",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const store = yield* VibeStore;
        yield* boards.updateBoard({ projectId, status: "paused" });

        const reviewingItem = yield* boards.createItem({
          projectId,
          title: "In review",
          description: "",
        });
        const mergingItem = yield* boards.createItem({
          projectId,
          title: "Merging",
          description: "",
        });
        const readyItem = yield* boards.createItem({
          projectId,
          title: "Ready to release",
          description: "",
        });
        const shippedWorktreeItem = yield* boards.createItem({
          projectId,
          title: "Shipped worktree",
          description: "",
        });
        const doneFolderItem = yield* boards.createItem({
          projectId,
          title: "Done folder",
          description: "",
        });
        const mergedFolderItem = yield* boards.createItem({
          projectId,
          title: "Merged folder",
          description: "",
        });
        const archivedNoCheckoutItem = yield* boards.createItem({
          projectId,
          title: "Resolved deploy recovery without checkout",
          description: "",
        });

        const saveStatus = (
          itemId: VibeItemId,
          status: VibeItemRecord["status"],
          workspaceKind: VibeItemRecord["workspaceKind"],
          mergedCommit: string | null = null,
        ) =>
          Effect.gen(function* () {
            const record = yield* getItem(itemId);
            yield* store.saveItem({ ...record, status, workspaceKind, mergedCommit });
          });

        yield* saveStatus(reviewingItem.itemId, "reviewing", "worktree");
        yield* saveStatus(mergingItem.itemId, "merging", "worktree");
        yield* saveStatus(readyItem.itemId, "ready-to-release", "worktree");
        yield* saveStatus(shippedWorktreeItem.itemId, "done", "worktree");
        yield* saveStatus(doneFolderItem.itemId, "done", "folder");
        yield* saveStatus(mergedFolderItem.itemId, "done", "folder", "deadbeef");
        yield* saveStatus(archivedNoCheckoutItem.itemId, "done", null, null);

        const baseRelease = {
          projectId,
          baseBranch: "main",
          releaseVersion: "1.0.0",
          status: "shipped" as const,
          autoApproved: false,
          itemIds: [shippedWorktreeItem.itemId],
          itemTitles: ["Shipped worktree"],
          landedCommits: ["abc1234"],
          createdAt: "2026-06-01T11:55:00.000Z",
          shippedAt: "2026-06-01T12:00:00.000Z",
          deployThreadId: null,
          deploySummary: null,
          deployError: null,
          deployStartedAt: null,
          deployCompletedAt: null,
          deployFailureAcknowledgedAt: null,
          deployPromptMessageId: null,
          deployPromptDispatchedAt: null,
          deployPromptAttempts: NonNegativeInt.make(0),
          deployNudgedAt: null,
        } as const;

        yield* store.insertRelease({
          ...baseRelease,
          releaseId: VibeReleaseId.make("rel-queued"),
          deployStatus: "queued",
        });
        yield* store.insertRelease({
          ...baseRelease,
          releaseId: VibeReleaseId.make("rel-running"),
          deployStatus: "running",
          deployStartedAt: "2026-06-01T12:00:00.000Z",
          deployEstimatedCompletionAt: "2026-06-01T12:10:00.000Z",
        });
        const sql = yield* SqlClient.SqlClient;
        const audit = ThreadId.make("vibe-release:" + projectId + ":e1");
        const deployment = ThreadId.make("vibe-deploy:rel-succeeded:run");
        const sharedItems = [shippedWorktreeItem.itemId, doneFolderItem.itemId];
        for (const threadId of [audit, deployment]) {
          yield* sql`INSERT INTO projection_threads
           (thread_id,project_id,title,created_at,updated_at,runtime_mode,interaction_mode)
           VALUES (${threadId},${projectId},'Shared',${baseRelease.createdAt},${baseRelease.createdAt},'full-access','default')`;
        }
        for (const itemId of sharedItems) {
          yield* sql`INSERT INTO projection_thread_messages
           (message_id,thread_id,role,text,is_streaming,created_at,updated_at)
           VALUES (${"vibe:release-shared-recovery:" + itemId + ":run"},${audit},'user','Audit',0,${baseRelease.createdAt},${baseRelease.createdAt})`;
        }
        yield* store.insertRelease({
          ...baseRelease,
          itemIds: sharedItems,
          itemTitles: ["Shipped worktree", "Folder"],
          deployThreadId: deployment,
          releaseId: VibeReleaseId.make("rel-succeeded"),
          deployStatus: "succeeded",
        });
        yield* store.insertRelease({
          ...baseRelease,
          releaseId: VibeReleaseId.make("rel-failed"),
          deployStatus: "failed",
          deployError: "Script failed",
        });

        const overview = yield* boards.overview;
        const summary = overview.boards[0];
        assert.ok(summary);
        assert.deepStrictEqual(summary.counts, {
          queued: 0,
          working: 0,
          reviewing: 1,
          merging: 1,
          readyToRelease: 1,
          // merging (1) + ready-to-release (1) + folder done (1); shipped worktree done is excluded
          done: 3,
          needsYou: 0,
        });
        assert.strictEqual(summary.activeDeployCount, 2);
        for (const itemId of sharedItems) {
          assert.deepStrictEqual(
            summary.itemChatLinks
              ?.filter((link) => link.itemId === itemId)
              .map((link) => link.threadId),
            [deployment, audit],
          );
        }
        assert.deepStrictEqual(summary.activeDeploy, {
          releaseId: VibeReleaseId.make("rel-running"),
          deployStatus: "running",
          deployStartedAt: "2026-06-01T12:00:00.000Z",
          deployEstimatedCompletionAt: "2026-06-01T12:10:00.000Z",
        });

        const snap = yield* boards.snapshot(projectId);
        assert.strictEqual(snap.activeDeployCount, 2);

        for (let index = 0; index < 20; index++) {
          yield* store.insertRelease({
            ...baseRelease,
            releaseId: VibeReleaseId.make(`newer-${index}`),
            createdAt: "2026-06-02T11:55:00.000Z",
            deployStatus: "succeeded",
          });
        }
        const runningId = VibeReleaseId.make("rel-running");
        const recovery = yield* getItem(reviewingItem.itemId);
        yield* store.saveItem({
          ...recovery,
          deployRecovery: {
            releaseId: runningId,
            targetBranch: "main",
            deployThreadId: null,
            failedAt: baseRelease.shippedAt,
            manual: true,
          },
        });
        yield* store.saveDeployHold(runningId, recovery.itemId);
        yield* store.insertRelease({
          ...baseRelease,
          projectId: ProjectId.make("other-project"),
          releaseId: VibeReleaseId.make("other-running"),
          deployStatus: "running",
        });
        const live = yield* boards.snapshot(projectId);
        assert.strictEqual(live.activeDeployCount, 2);
        for (const view of [live, yield* boards.releasePreview(projectId)]) {
          assert.strictEqual(view.recentReleases.length, 22);
          assert.deepStrictEqual(
            view.recentReleases.slice(20).map((r) => [r.releaseId, r.deployStatus, r.itemTitles]),
            [
              [runningId, "running", []],
              [VibeReleaseId.make("rel-queued"), "queued", []],
            ],
          );
        }
        yield* store.saveRelease({ ...baseRelease, releaseId: runningId, deployStatus: "failed" });
        assert.strictEqual((yield* boards.snapshot(projectId)).activeDeployCount, 1);
        yield* store.saveRelease({
          ...baseRelease,
          releaseId: VibeReleaseId.make("rel-queued"),
          deployStatus: null,
        });
        const ended = yield* boards.snapshot(projectId);
        assert.strictEqual(ended.activeDeployCount, 0);
        assert.strictEqual(ended.recentReleases.length, 21);
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "immediately switches active Builder and Reviewer chats when board models change",
    () => {
      const world = newWorld();
      const updatedBuilder: ModelSelection = {
        instanceId: ProviderInstanceId.make("builder-2"),
        model: "claude-sonnet-5-5",
      };
      const updatedReviewer: ModelSelection = {
        instanceId: ProviderInstanceId.make("reviewer-2"),
        model: "claude-opus-5-5",
      };
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const item = yield* startItem(world, "Live switch test");
        assert.ok(item.workerThreadId);

        // Simulate an active running turn on the Builder chat.
        const workerShell = world.shells.get(item.workerThreadId)!;
        const activeTurnId = TurnId.make("turn-active-1");
        world.shells.set(item.workerThreadId, {
          ...workerShell,
          session: {
            threadId: item.workerThreadId,
            status: "running",
            providerName: "mock",
            runtimeMode: "full-access",
            activeTurnId,
            lastError: null,
            updatedAt: "2026-06-01T12:00:05.000Z",
          } as never,
        });

        yield* boards.updateBoard({ projectId, modelSelection: updatedBuilder });
        yield* scheduler.drain;

        const metaUpdate = world.commands.find(
          (command) =>
            command.type === "thread.meta.update" && command.threadId === item.workerThreadId,
        );
        assert.ok(metaUpdate && metaUpdate.type === "thread.meta.update");
        assert.deepStrictEqual(metaUpdate.modelSelection, updatedBuilder);

        const switchTurn = lastTurnStart(world);
        assert.strictEqual(switchTurn.threadId, item.workerThreadId);
        assert.strictEqual(switchTurn.expectedActiveTurnId, activeTurnId);
        assert.deepStrictEqual(switchTurn.modelSelection, updatedBuilder);
        assert.include(switchTurn.message.text, "Settings updated: claude-sonnet-5-5");

        // The switched turn ends, so its session goes idle.
        const switchedShell = world.shells.get(item.workerThreadId)!;
        world.shells.set(item.workerThreadId, {
          ...switchedShell,
          session: { ...switchedShell.session!, status: "ready", activeTurnId: null },
        });
        // Hand in work and verify Reviewer also switches immediately mid-turn.
        const review = yield* handInAndOpenReview(world, item.itemId);
        const revShell = world.shells.get(review.reviewerThreadId)!;
        const revActiveTurn = TurnId.make("turn-rev-active-1");
        world.shells.set(review.reviewerThreadId, {
          ...revShell,
          session: {
            threadId: review.reviewerThreadId,
            status: "running",
            providerName: "mock",
            runtimeMode: "full-access",
            activeTurnId: revActiveTurn,
            lastError: null,
            updatedAt: "2026-06-01T12:01:00.000Z",
          } as never,
        });

        yield* boards.updateBoard({ projectId, reviewerModelSelection: updatedReviewer });
        yield* scheduler.drain;

        const revSwitch = lastTurnStart(world);
        assert.strictEqual(revSwitch.threadId, review.reviewerThreadId);
        assert.strictEqual(revSwitch.expectedActiveTurnId, revActiveTurn);
        assert.strictEqual(revSwitch.runtimeMode, "full-access");
        assert.deepStrictEqual(revSwitch.modelSelection, updatedReviewer);
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "flags usage-limit pauses immediately and resumes automatically when model changes",
    () => {
      const world = newWorld();
      const fallbackModel: ModelSelection = {
        instanceId: ProviderInstanceId.make("provider-b"),
        model: "gemini-4-neon",
      };
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const item = yield* startItem(world, "Usage pause recovery");
        assert.ok(item.workerThreadId && item.promptMessageId);

        yield* settleTurn(world, {
          threadId: item.workerThreadId,
          messageId: item.promptMessageId,
          state: "error",
          lastError: "You've hit your usage limit. Resets at 5pm.",
        });
        yield* drainSettled;

        const paused = yield* getItem(item.itemId);
        assert.strictEqual(paused.status, "needs-you");
        assert.strictEqual(paused.attention?.kind, "usage-limit");

        const overview = yield* boards.overview;
        const summary = overview.boards[0];
        assert.ok(summary?.attentionItems && summary.attentionItems.length === 1);
        assert.strictEqual(summary.attentionItems[0]?.kind, "usage-limit");

        // While a board's Builder/Advisor is paused on a usage limit, keep queued items
        // waiting cleanly in Queue instead of churning through the queue into doomed worktrees.
        const waitingNext = yield* boards.createItem({
          projectId,
          title: "Stay queued during usage limit",
          description: "Should wait until model switches.",
        });
        yield* drainSettled;
        assert.strictEqual((yield* getItem(waitingNext.itemId)).status, "queued");
        assert.isNull((yield* getItem(waitingNext.itemId)).worktreePath);

        // Switching the Builder model automatically revives the usage-paused item.
        yield* boards.updateBoard({ projectId, modelSelection: fallbackModel });
        const revived = yield* getItem(item.itemId);
        assert.strictEqual(revived.status, "queued");
        assert.strictEqual(revived.attention, null);
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect("keeps a restart pickup when its receipt arrives before board retry", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const scheduler = yield* VibeScheduler;
      const item = yield* startItem(world, "Restart continuity");
      assert.ok(item.workerThreadId && item.promptMessageId);

      // Simulate bootRecovery marking an in-flight turn incomplete with no pendingWork.
      yield* settleTurn(world, {
        threadId: item.workerThreadId,
        messageId: item.promptMessageId,
        state: "incomplete",
      });
      yield* drainSettled;
      // Still within the restart grace window (so native startup auto-resume gets first dibs).
      assert.strictEqual((yield* getItem(item.itemId)).status, "working");

      yield* TestClock.adjust(Duration.millis(VIBE_RESTART_RESUME_GRACE_MS));
      yield* scheduler.drain;

      const resumed = lastTurnStart(world);
      assert.strictEqual(resumed.threadId, item.workerThreadId);
      assert.include(resumed.message.text, "Solla restarted");
      assert.strictEqual((yield* getItem(item.itemId)).status, "working");

      const { threadId, createdAt } = resumed;
      const { messageId } = resumed.message;
      assert.match(messageId, /^vibe:resume:/u);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO thread_work_obligations
        (obligation_id,thread_id,source_turn_id,kind,state,provider_instance_id,blocked_reason,created_at,updated_at)
        VALUES ('restart',${threadId},${`turn-start:${messageId}`},'active-turn-recovery','cancelled','codex','thread.turn-interrupt-requested',${createdAt},${createdAt})`;
      yield* drainSettled;
      assert.strictEqual((yield* getItem(item.itemId)).attention?.kind, "dispatch-failed");

      // A consumption receipt can arrive without a new provider turn binding.
      const at = DateTime.formatIso(yield* DateTime.now);
      yield* sql`INSERT INTO projection_thread_activities
        (activity_id,thread_id,kind,tone,summary,payload_json,created_at)
        VALUES ('late',${threadId},'message.delivered','info','Accepted',json_object('messageId',${messageId}),${at})`;
      const retried = yield* boards.retryItem(item.itemId, "front");
      assert.strictEqual(retried.status, "working");
      assert.isNull(retried.attention);
      yield* scheduler.drain;
      assert.strictEqual((yield* getItem(item.itemId)).promptMessageId, messageId);
      assert.lengthOf(turnStarts(world), 2);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect("returns in-progress and in-review items back to the queue via moveItem", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const first = yield* startItem(world, "Active item");
      const second = yield* boards.createItem({
        projectId,
        title: "Waiting item",
        description: "",
      });

      // Dragging In-progress item back to queue interrupts its worker and places it in queue.
      const movedBack = yield* boards.moveItem({
        itemId: first.itemId,
        beforeItemId: null,
      });
      assert.strictEqual(movedBack.status, "queued");
      assert.ok(
        world.commands.some(
          (command) =>
            command.type === "thread.turn.interrupt" && command.threadId === first.workerThreadId,
        ),
      );
      // Since another item was waiting, the board stays running.
      assert.strictEqual((yield* boards.ensureBoard(projectId)).status, "running");

      // Dragging an In-review item back to queue cancels the review without burning rounds.
      const scheduler = yield* VibeScheduler;
      yield* scheduler.drain; // claims Waiting item
      yield* scheduler.drain; // dispatches prompt for Waiting item
      const review = yield* handInAndOpenReview(world, second.itemId);
      const beforeLimit = (yield* getItem(second.itemId)).reviewRoundLimit;
      const reviewMoved = yield* boards.moveItem({
        itemId: second.itemId,
        beforeItemId: first.itemId,
      });
      assert.strictEqual(reviewMoved.status, "queued");
      assert.strictEqual(reviewMoved.reviewRoundLimit, beforeLimit + 1);
      // Dropped at the front of the queue: board pauses so it does not bounce
      // immediately back into working with a confusing resume message.
      assert.strictEqual((yield* boards.ensureBoard(projectId)).status, "paused");
      const turnsBeforeDrain = turnStarts(world).length;
      yield* scheduler.drain;
      assert.strictEqual(turnStarts(world).length, turnsBeforeDrain);
      assert.ok(
        world.commands.some(
          (command) =>
            command.type === "thread.turn.interrupt" &&
            command.threadId === review.reviewerThreadId,
        ),
      );
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect(
    "persists item tags and attachments and notifies the active agent on attachment updates",
    () => {
      const world = newWorld();
      const upload = mockupUpload;
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const created = yield* boards.createItem({
          projectId,
          title: "Tagged & attached item",
          description: "Build from the mockup.",
          itemType: "feature",
          priority: "high",
          tags: ["ui" as VibeTag, "mobile" as VibeTag],
          attachments: [upload],
        });
        assert.strictEqual(created.itemType, "feature");
        assert.strictEqual(created.priority, "high");
        assert.deepStrictEqual(created.tags, ["ui", "mobile"]);
        assert.strictEqual(created.attachments?.length, 1);

        // Start working -> initial Builder prompt receives the attachment.
        yield* scheduler.drain;
        yield* scheduler.drain;
        const firstPrompt = lastTurnStart(world);
        assert.strictEqual(firstPrompt.message.attachments.length, 1);

        yield* TestClock.adjust(Duration.millis(VIBE_PROMPT_START_STALL_MS + 1));
        yield* scheduler.drain;
        const retry = lastTurnStart(world);
        assert.notStrictEqual(retry.commandId, firstPrompt.commandId);
        assert.deepStrictEqual(retry.message, firstPrompt.message);

        // While actively working, update tags + add a second attachment -> notifies active Builder!
        const secondUpload: UploadChatImageAttachment = {
          ...upload,
          name: "follow-up.png" as UploadChatImageAttachment["name"],
        };
        const updated = yield* boards.updateItem({
          itemId: created.itemId,
          priority: "blocker",
          addAttachments: [secondUpload],
        });
        assert.strictEqual(updated.priority, "blocker");
        assert.strictEqual(updated.attachments?.length, 2);

        const noticeTurn = lastTurnStart(world);
        assert.strictEqual(noticeTurn.threadId, firstPrompt.threadId);
        assert.include(noticeTurn.message.text, "updated the attachments");
        assert.include(noticeTurn.message.text, "follow-up.png");
        assert.strictEqual(noticeTurn.message.attachments.length, 1);
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "inherits the environment worktree setting until a project choice and restores it on reset",
    () => {
      const world = newWorld();
      const settings = Layer.mock(ServerSettingsService)({
        getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, keepVibeWorktrees: true }),
      });
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const request = { projectId, title: "New card", description: "Test retention" };
        const first = yield* boards.createItem(request);
        assert.isTrue(first.keepWorktree);
        assert.isNull((yield* boards.snapshot(projectId)).board.keepWorktreeDefault);
        const second = yield* boards.createItem({ ...request, keepWorktree: false });
        assert.isFalse(second.keepWorktree);
        assert.isFalse((yield* boards.createItem(request)).keepWorktree);
        yield* boards.setWorktreeRetention({ projectId, itemId: second.itemId, keep: true });
        assert.isFalse((yield* boards.snapshot(projectId)).board.keepWorktreeDefault);
        yield* boards.updateBoard({ projectId, keepWorktreeDefault: null });
        assert.isTrue((yield* boards.createItem(request)).keepWorktree);
        assert.isTrue((yield* getItem(first.itemId)).keepWorktree);
      }).pipe(Effect.provide(makeLayer(world).pipe(Layer.provide(settings))));
    },
  );

  it.effect(
    "auto-intake launches a triage chat with uploaded media and resolves attachmentIds on item create",
    () => {
      const world = newWorld();
      const tinyPngDataUrl =
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
      const upload: UploadChatImageAttachment = {
        type: "image",
        name: "bug-screenshot.png" as UploadChatImageAttachment["name"],
        mimeType: "image/png" as UploadChatImageAttachment["mimeType"],
        sizeBytes: NonNegativeInt.make(68),
        dataUrl: tinyPngDataUrl as UploadChatImageAttachment["dataUrl"],
      };
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const result = yield* boards.autoIntake({
          projectId,
          prompt: "Button flickers on mobile after pasting a screenshot.",
          keepWorktree: true,
          attachments: [upload],
        });
        assert.isTrue(result.threadId.startsWith("vibe-intake:"));

        const intakeTurn = lastTurnStart(world);
        assert.strictEqual(intakeTurn.threadId, result.threadId);
        assert.include(intakeTurn.message.text, "Button flickers on mobile");
        assert.include(intakeTurn.message.text, "vibe_board");
        assert.strictEqual(intakeTurn.message.attachments.length, 1);
        const persistedId = intakeTurn.message.attachments[0]!.id;
        assert.include(intakeTurn.message.text, persistedId);

        assert.isTrue((yield* boards.snapshot(projectId)).board.keepWorktreeDefault);
        yield* boards.updateBoard({ projectId, keepWorktreeDefault: false });
        // Simulate the triage agent creating a tagged Vibe item referencing that attachmentId.
        const created = yield* boards.createItem(
          {
            projectId,
            title: "Fix mobile button flicker",
            description: "Reported via Auto intake.",
            itemType: "bug",
            priority: "high",
            tags: ["mobile" as VibeTag],
            attachmentIds: [persistedId],
          },
          { intakeThreadId: result.threadId, enforceAllowedTags: true },
        );
        assert.isTrue(created.keepWorktree);
        assert.isFalse((yield* boards.snapshot(projectId)).board.keepWorktreeDefault);
        assert.strictEqual(created.itemType, "bug");
        assert.strictEqual(created.priority, "high");
        assert.deepStrictEqual(created.tags, ["mobile"]);
        assert.strictEqual(created.attachments?.length, 1);
        assert.strictEqual(created.attachments?.[0]?.id, persistedId);
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect("auto-intake chat is archived, not settled, in the pass after its route ends", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const scheduler = yield* VibeScheduler;
      const { threadId } = yield* boards.autoIntake({ projectId, prompt: "Route this" });
      const lifecycle = () =>
        world.commands.flatMap((command) =>
          (command.type === "thread.archive" || command.type === "thread.settle") &&
          command.threadId === threadId
            ? [command.type]
            : [],
        );
      yield* scheduler.drain;
      assert.deepStrictEqual(lifecycle(), []);

      yield* boards.recordAutoIntakeRouting({
        intakeThreadId: threadId,
        outcome: "notified_thread",
      });
      const now = DateTime.formatIso(yield* DateTime.now);
      world.shells.set(threadId, {
        ...world.shells.get(threadId)!,
        latestTurn: {
          turnId: TurnId.make("turn-routed"),
          state: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          assistantMessageId: null,
        },
      });
      yield* scheduler.drain;
      yield* scheduler.drain;
      assert.deepStrictEqual(lifecycle(), ["thread.archive"]);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect(
    "auto-intake prefers the Builder model over the heavier Advisor model when both are set",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const builderModel = {
          provider: "codex" as const,
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-builder",
        };
        const advisorModel = {
          provider: "codex" as const,
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-advisor-heavy",
        };
        yield* boards.updateBoard({
          projectId,
          modelSelection: builderModel,
          advisorModelSelection: advisorModel,
        });

        const intake = yield* boards.autoIntake({
          projectId,
          prompt: "Fix button spacing",
        });
        assert.strictEqual(world.shells.get(intake.threadId)?.modelSelection.model, "gpt-builder");
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "derives tags from the board's allowed set on agent creation when absent or empty, preserves valid supplied tags, and handles empty allowed sets gracefully",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const sql = yield* SqlClient.SqlClient;

        // Absent tags on agent creation derives 1-3 tags from default allowed set.
        const omitted = yield* boards.createItem(
          {
            projectId,
            title: "Fix mobile navigation drawer clipping",
            description: "Header menu overlaps on narrow viewports in dark mode.",
            itemType: "bug",
            priority: "high",
          },
          { enforceAllowedTags: true },
        );
        const omittedTags = omitted.tags ?? [];
        assert.isAbove(omittedTags.length, 0);
        assert.isAtMost(omittedTags.length, 3);
        assert.include(omittedTags, "ui");
        assert.include(omittedTags, "mobile");

        // Empty array tags also derive from the board's allowed set.
        const emptyTags = yield* boards.createItem(
          {
            projectId,
            title: "Add OAuth token refresh endpoint test coverage",
            description: "Ensure expired bearer sessions renew cleanly.",
            tags: [],
          },
          { enforceAllowedTags: true },
        );
        const derivedEmptyTags = emptyTags.tags ?? [];
        assert.isAbove(derivedEmptyTags.length, 0);
        assert.isAtMost(derivedEmptyTags.length, 3);
        assert.include(derivedEmptyTags, "auth");

        // Valid caller-supplied tags are preserved untouched (no extra tags appended).
        const explicit = yield* boards.createItem(
          {
            projectId,
            title: "Fix mobile modal focus trap",
            description: "Keyboard accessibility issue.",
            tags: ["ux" as VibeTag],
          },
          { enforceAllowedTags: true },
        );
        assert.deepStrictEqual(explicit.tags, ["ux"]);

        // Non-agent (human) createItem with no tags stays untagged without error.
        const humanUntagged = yield* boards.createItem({
          projectId,
          title: "Untagged manual ticket",
          description: "Human left tags blank intentionally.",
        });
        assert.deepStrictEqual(humanUntagged.tags, []);

        // Custom board allowedTags governs creation-time derivation without inventing default tags.
        yield* boards.updateBoard({
          projectId,
          allowedTags: ["rendering" as VibeTag, "shaders" as VibeTag, "audio" as VibeTag],
        });
        const customDerived = yield* boards.createItem(
          {
            projectId,
            title: "Fix terrain shader banding",
            description: "Specular artifacts in coastal rendering.",
            tags: [],
          },
          { enforceAllowedTags: true },
        );
        assert.deepStrictEqual(customDerived.tags, ["shaders", "rendering"]);

        // A board with no usable allowedTags (e.g. legacy empty array) succeeds with [] without inventing tags.
        yield* sql`
          UPDATE vibe_boards
          SET allowed_tags_json = '[]'
          WHERE project_id = ${projectId}
        `;
        const noUsableTags = yield* boards.createItem(
          {
            projectId,
            title: "Urgent database migration hotfix",
            description: "Needs immediate rollout.",
          },
          { enforceAllowedTags: true },
        );
        assert.deepStrictEqual(noUsableTags.tags, []);
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect("renames custom tags across board items and persists tag colors", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const first = yield* boards.createItem({
        projectId,
        title: "Road curb polish",
        description: "",
        tags: ["road" as VibeTag, "ui" as VibeTag],
      });
      const second = yield* boards.createItem({
        projectId,
        title: "Road drainage",
        description: "",
        tags: ["Road" as VibeTag, "roads" as VibeTag],
      });

      const updated = yield* boards.renameTag({
        projectId,
        fromTag: "road" as VibeTag,
        toTag: "roads" as VibeTag,
        color: "emerald",
      });
      assert.strictEqual(updated.board.tagStyles?.["tag:roads"]?.color, "emerald");
      const firstAfter = updated.items.find((entry) => entry.itemId === first.itemId);
      const secondAfter = updated.items.find((entry) => entry.itemId === second.itemId);
      assert.deepStrictEqual(firstAfter?.tags, ["roads", "ui"]);
      assert.deepStrictEqual(secondAfter?.tags, ["roads"]);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect(
    "enforces board curated allowed tags for agent writes while supporting custom board tags and legacy items",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;

        // Agent create_item normalizes case and safe aliases onto canonical default tags.
        const aliased = yield* boards.createItem(
          {
            projectId,
            title: "Add E2E check for navbar",
            description: "Cover responsive menu.",
            itemType: "feature",
            priority: "medium",
            tags: ["UI" as VibeTag, "qa" as VibeTag, "frontend" as VibeTag],
          },
          { enforceAllowedTags: true },
        );
        assert.deepStrictEqual(aliased.tags, ["ui", "testing"]);

        // Agent create_item rejects arbitrary tags and itemType/priority duplicates.
        const rejectedCreate = yield* boards
          .createItem(
            {
              projectId,
              title: "Optimize terrain mesh",
              description: "Reduce frame time.",
              tags: ["performance" as VibeTag, "collision" as VibeTag],
            },
            { enforceAllowedTags: true },
          )
          .pipe(Effect.flip);
        assert.strictEqual(rejectedCreate._tag, "VibeInvalidRequestError");
        assert.include(rejectedCreate.message, '"performance"');
        assert.include(rejectedCreate.message, '"collision"');
        assert.include(rejectedCreate.message, "itemType or priority");

        // Agent update_item rejects disallowed tags too.
        const rejectedUpdate = yield* boards
          .updateItem(
            {
              itemId: aliased.itemId,
              tags: ["hygiene" as VibeTag],
            },
            { enforceAllowedTags: true },
          )
          .pipe(Effect.flip);
        assert.strictEqual(rejectedUpdate._tag, "VibeInvalidRequestError");
        assert.include(rejectedUpdate.message, '"hygiene"');

        // Agent rename_tag rejects disallowed target tags, while allowing consolidation into curated tags.
        const legacyItem = yield* boards.createItem({
          projectId,
          title: "Existing item with legacy tags",
          description: "Created before curated tags.",
          itemType: "bug",
          priority: "high",
          tags: ["collision" as VibeTag, "physics" as VibeTag],
        });
        const rejectedRename = yield* boards
          .renameTag(
            {
              projectId,
              fromTag: "collision" as VibeTag,
              toTag: "arbitrary-new-tag" as VibeTag,
            },
            { enforceAllowedTags: true },
          )
          .pipe(Effect.flip);
        assert.strictEqual(rejectedRename._tag, "VibeInvalidRequestError");

        // Human (non-enforced) edits can remove one legacy tag while another legacy tag remains.
        const humanEdited = yield* boards.updateItem({
          itemId: legacyItem.itemId,
          tags: ["physics" as VibeTag],
        });
        assert.deepStrictEqual(humanEdited.tags, ["physics"]);

        // Board settings reject reserved itemType/priority tags in custom allowedTags.
        const badBoardTags = yield* boards
          .updateBoard({
            projectId,
            allowedTags: ["rendering" as VibeTag, "perf" as VibeTag],
          })
          .pipe(Effect.flip);
        assert.strictEqual(badBoardTags._tag, "VibeInvalidRequestError");
        assert.include(badBoardTags.message, "itemType or priority");

        // Custom board allowedTags persist and govern agent create_item, rename_tag, and autoIntake prompts.
        const configured = yield* boards.updateBoard({
          projectId,
          allowedTags: ["Rendering" as VibeTag, "Shaders" as VibeTag, "rendering" as VibeTag],
        });
        assert.deepStrictEqual(configured.board.allowedTags, ["rendering", "shaders"]);

        const customTagged = yield* boards.createItem(
          {
            projectId,
            title: "Fix cloud shader",
            description: "Banding at horizon.",
            tags: ["SHADERS" as VibeTag],
          },
          { enforceAllowedTags: true },
        );
        assert.deepStrictEqual(customTagged.tags, ["shaders"]);

        // Renaming a curated tag keeps board.allowedTags in sync.
        const renamedBoard = yield* boards.renameTag({
          projectId,
          fromTag: "shaders" as VibeTag,
          toTag: "materials" as VibeTag,
        });
        assert.deepStrictEqual(renamedBoard.board.allowedTags, ["rendering", "materials"]);

        // Auto-intake prompt lists the board's custom allowed tags.
        const intake = yield* boards.autoIntake({
          projectId,
          prompt: "Fix specular artifacts on wet rock.",
        });
        const intakeTurn = lastTurnStart(world);
        assert.strictEqual(intakeTurn.threadId, intake.threadId);
        assert.include(intakeTurn.message.text, "`rendering`, `materials`");

        // Passing null resets board.allowedTags back to default canonical tags.
        const reset = yield* boards.updateBoard({ projectId, allowedTags: null });
        assert.strictEqual(reset.board.allowedTags, null);
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  for (const origin of ["startup", "builder"] as const) {
    it.effect(
      `continues a dropped shared ${origin} reply past the previous limit without replaying the builder brief`,
      () => {
        const world = newWorld();
        return Effect.gen(function* () {
          yield* setUp;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const item = yield* startItem(world);
          const threadId = item.workerThreadId!;
          const lastError =
            "The provider did not return an addressed JSON reply. No other chat’s response was used.";
          const pause = (messageId: string) =>
            Effect.gen(function* () {
              yield* settleTurn(world, { threadId, messageId, state: "error", lastError });
              const now = DateTime.formatIso(yield* DateTime.now);
              yield* store.saveItem({
                ...(yield* getItem(item.itemId)),
                status: "needs-you",
                attention: { kind: "turn-failed", message: lastError, at: now },
              });
            });
          yield* pause("manual-retry");
          yield* scheduler.drain;
          assert.equal((yield* getItem(item.itemId)).status, "needs-you");
          let previousPromptMessageId = item.promptMessageId!;
          for (let attempt = 1; attempt <= VIBE_MAX_SHARED_RECOVERY_ATTEMPTS + 2; attempt += 1) {
            yield* pause(
              origin === "startup"
                ? `startup-auto-resume-message:builder:${attempt}`
                : previousPromptMessageId,
            );
            if (attempt === 1) {
              const shell = world.shells.get(threadId)!;
              world.shells.set(threadId, { ...shell, hasPendingUserInput: true });
              yield* scheduler.drain;
              assert.equal((yield* getItem(item.itemId)).status, "needs-you");
              world.shells.set(threadId, shell);
            }
            yield* TestClock.adjust(Duration.minutes(6));
            yield* scheduler.drain;
            yield* scheduler.drain;
            const recovered = yield* getItem(item.itemId);
            assert.equal(recovered.status, "working");
            assert.equal(recovered.workerThreadId, threadId);
            assert.include(recovered.promptText!, "Never repeat a recorded action");
            assert.notEqual(recovered.promptMessageId, previousPromptMessageId);
            assert.lengthOf(turnStarts(world), attempt + 1);
            previousPromptMessageId = recovered.promptMessageId!;
          }
        }).pipe(Effect.provide(makeLayer(world)));
      },
    );
  }

  it.effect(
    "auto-resumes a live builder missing shared reply (including switched/resumed prompts) after the short grace window, with capped backoff past the former limit",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        const item = yield* startItem(world, "Suppress transient stopped alert");
        const threadId = item.workerThreadId!;
        const lastError =
          "The provider did not return an addressed JSON reply. No other chat’s response was used.";

        // Simulate a model-switch prompt message ID (`vibe:switch:...`) so we verify recovery
        // no longer excludes switched/resumed builder prompts or waits 2 minutes.
        const switchedMessageId = MessageId.make(`vibe:switch:${threadId}:abc`);
        yield* store.saveItem({
          ...(yield* getItem(item.itemId)),
          promptMessageId: switchedMessageId,
        });

        let currentMessageId = switchedMessageId;
        for (let attempt = 1; attempt <= VIBE_MAX_SHARED_RECOVERY_ATTEMPTS + 2; attempt += 1) {
          yield* settleTurn(world, {
            threadId,
            messageId: currentMessageId,
            state: "error",
            lastError,
          });
          yield* TestClock.adjust(
            Duration.millis(VIBE_RESTART_RESUME_GRACE_MS * 2 ** (attempt - 1) + 1),
          );
          yield* scheduler.drain;
          yield* TestClock.adjust(
            Duration.millis(VIBE_RESTART_RESUME_GRACE_MS * 2 ** (attempt - 1) + 1),
          );
          yield* scheduler.drain;

          const recovered = yield* getItem(item.itemId);
          assert.equal(recovered.status, "working");
          assert.isNull(recovered.attention);
          assert.include(recovered.promptText!, "Never repeat a recorded action");
          assert.notEqual(recovered.promptMessageId, currentMessageId);
          const overviewWhileRecovered = yield* boards.overview;
          const boardWhileRecovered = overviewWhileRecovered.boards.find(
            (entry) => entry.projectId === projectId,
          );
          assert.deepEqual(boardWhileRecovered?.attentionItems ?? [], []);
          currentMessageId = recovered.promptMessageId!;
        }
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );
  it.effect(
    "clears needs-you automatically when the user resumes the chat or switches the Builder model",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const item = yield* startItem(world, "Recover from usage limit");
        assert.ok(item.workerThreadId && item.promptMessageId);

        // Simulate a usage-limit pause on the worker chat.
        const existingShell = world.shells.get(item.workerThreadId)!;
        world.shells.set(item.workerThreadId, {
          ...existingShell,
          session: {
            ...(existingShell.session ?? {
              threadId: item.workerThreadId,
              providerName: "mock-provider",
              runtimeMode: "full-access",
              activeTurnId: null,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            }),
            status: "error",
            activeTurnId: null,
            lastError: "Usage limit exceeded",
          },
        });
        yield* settleTurn(world, {
          threadId: item.workerThreadId,
          messageId: item.promptMessageId,
          state: "error",
        });
        yield* drainSettled;
        const paused = yield* getItem(item.itemId);
        assert.strictEqual(paused.status, "needs-you");
        assert.strictEqual(paused.attention?.kind, "usage-limit");

        // 1) Switching the board's Builder model auto-resumes the usage-limited item.
        const nextModel: ModelSelection = {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: "gemini-4-neon",
          options: [{ id: "effort", value: "medium" }],
        };
        yield* boards.updateBoard({ projectId, modelSelection: nextModel });
        const scheduler = yield* VibeScheduler;
        yield* scheduler.drain;

        const resumedByModel = yield* getItem(item.itemId);
        assert.strictEqual(resumedByModel.status, "working");
        assert.strictEqual(resumedByModel.attention, null);
        const switchTurn = lastTurnStart(world);
        assert.strictEqual(switchTurn.threadId, item.workerThreadId);
        assert.deepStrictEqual(switchTurn.modelSelection, nextModel);

        // 2) If stopped again and the user manually resumes the chat, needs-you clears automatically.
        assert.ok(resumedByModel.promptMessageId);
        yield* settleTurn(world, {
          threadId: item.workerThreadId,
          messageId: resumedByModel.promptMessageId,
          state: "interrupted",
        });
        yield* drainSettled;
        const stopped = yield* getItem(item.itemId);
        assert.strictEqual(stopped.status, "needs-you");

        resumeBuilderChat(world, item.workerThreadId);
        yield* scheduler.drain;

        const resumedManually = yield* getItem(item.itemId);
        assert.strictEqual(resumedManually.status, "working");
        assert.strictEqual(resumedManually.attention, null);
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect("persists all five Codex role selections independently", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const selection = (effort: string): ModelSelection => ({
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6.3-astra",
        options: [
          { id: "reasoningEffort", value: effort },
          { id: "serviceTier", value: "default" },
        ],
      });
      const medium = selection("medium");
      const high = selection("high");
      yield* boards.updateBoard({
        projectId,
        modelSelection: medium,
        advisorModelSelection: high,
        reviewerModelSelection: medium,
        releaseModelSelection: medium,
        deployModelSelection: medium,
        expectedWorkspaceRoot: world.workspaceRoot,
      });
      const { board } = yield* boards.snapshot(projectId);
      assert.deepStrictEqual(board.modelSelection, medium);
      assert.deepStrictEqual(board.advisorModelSelection, high);
      assert.deepStrictEqual(board.reviewerModelSelection, medium);
      assert.deepStrictEqual(board.releaseModelSelection, medium);
      assert.deepStrictEqual(board.deployModelSelection, medium);

      yield* boards.updateBoard({ projectId, releaseModelSelection: high });
      const reopened = yield* boards.snapshot(projectId);
      assert.deepStrictEqual(reopened.board.releaseModelSelection, high);
      assert.deepStrictEqual(reopened.board.deployModelSelection, medium);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect(
    "defaults to manual deploy mode, persists per-project deploy config, validates paths, and runs manual deploy with remembered model",
    () => {
      const world = newWorld();
      const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-deploy-manual-"));
      const git = (cwd: string, ...args: Array<string>) => {
        const result = runGit(cwd, args);
        if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
        return result.stdout.trim();
      };
      git(repo, "init", "--initial-branch=main");
      git(repo, "config", "user.name", "Test Author");
      git(repo, "config", "user.email", "work@example.com");
      git(repo, "config", "commit.gpgsign", "false");
      NodeFS.writeFileSync(NodePath.join(repo, "app.txt"), "one\n");
      git(repo, "add", "--all");
      git(repo, "commit", "--message", "initial");
      world.workspaceRoot = repo;

      return Effect.gen(function* () {
        const boards = yield* setUp;
        const initialSnapshot = yield* boards.snapshot(projectId);
        assert.strictEqual(initialSnapshot.board.releaseApproval, "auto");
        assert.strictEqual(initialSnapshot.board.deployMode, "manual");
        assert.deepStrictEqual(initialSnapshot.board.deployWorkflowFiles, []);
        assert.strictEqual(initialSnapshot.board.deployPrompt, null);
        assert.strictEqual(initialSnapshot.board.deployModelSelection, null);

        // Rejects path traversal and absolute workflow file paths.
        const badPathResult = yield* boards
          .updateBoard({
            projectId,
            deployWorkflowFiles: ["../secrets.sh" as VibeDeployWorkflowFile],
          })
          .pipe(Effect.result);
        assert.strictEqual(badPathResult._tag, "Failure");

        const deployModel: ModelSelection = {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        };
        const updated = yield* boards.updateBoard({
          projectId,
          releaseApproval: "manual",
          autoReleaseReview: false,
          deployMode: "manual",
          deployWorkflowFiles: [
            "./.github/workflows/deploy.yml" as VibeDeployWorkflowFile,
            "scripts/smoke-test.sh" as VibeDeployWorkflowFile,
          ],
          deployPrompt: "Verify health endpoint after deploy.",
          deployModelSelection: deployModel,
        });
        assert.strictEqual(updated.board.deployMode, "manual");
        assert.deepStrictEqual(updated.board.deployWorkflowFiles, [
          ".github/workflows/deploy.yml",
          "scripts/smoke-test.sh",
        ]);
        assert.strictEqual(updated.board.deployPrompt, "Verify health endpoint after deploy.");
        assert.deepStrictEqual(updated.board.deployModelSelection, deployModel);

        // Ship a release in manual deploy mode -> lands cleanly, does NOT auto-launch Deploy Agent.
        const item = yield* startItem(world, "Ship feature for manual deploy");
        NodeFS.appendFileSync(NodePath.join(repo, ".git/info/exclude"), "\n.env\n");
        const localSecret = NodePath.join(item.worktreePath!, ".env");
        NodeFS.writeFileSync(localSecret, "SECRET=keep-until-owner-finishes\n");
        NodeFS.writeFileSync(NodePath.join(item.worktreePath!, "app.txt"), "one\ntwo\n");
        const review = yield* handInAndOpenReview(world, item.itemId);
        yield* gradeAndSettle(world, review, passingGrades);
        const shipped = yield* boards.shipRelease({ projectId, releaseVersion: "v1.4.0" });
        const scheduler = yield* VibeScheduler;
        yield* scheduler.drain;

        const afterShip = yield* boards.snapshot(projectId);
        const release = afterShip.recentReleases.find(
          (entry) => entry.releaseId === shipped.releaseId,
        );
        assert.ok(release);
        assert.strictEqual(release.status, "shipped");
        assert.strictEqual(release.releaseVersion, "v1.4.0");
        assert.strictEqual(release.deployStatus, null);
        assert.strictEqual(release.deployThreadId, null);
        assert.isFalse(
          world.commands.some(
            (command) => command.type === "thread.create" && isVibeDeployThreadId(command.threadId),
          ),
        );

        // Manual trigger -> queues deploy, scheduler launches Deploy Agent with remembered model & prompt.
        const queued = yield* boards.deployRelease({ releaseId: shipped.releaseId });
        assert.strictEqual(queued.deployStatus, "queued");
        yield* scheduler.drain;

        const runningSnap = yield* boards.snapshot(projectId);
        const runningRelease = runningSnap.recentReleases.find(
          (entry) => entry.releaseId === shipped.releaseId,
        );
        assert.ok(runningRelease?.deployThreadId);
        assert.strictEqual(runningRelease.deployStatus, "running");
        assert.isTrue(isVibeDeployThreadId(runningRelease.deployThreadId));

        const deployTurn = world.commands.find(
          (command) =>
            command.type === "thread.turn.start" &&
            command.threadId === runningRelease.deployThreadId,
        );
        assert.ok(deployTurn && deployTurn.type === "thread.turn.start");
        assert.deepStrictEqual(deployTurn.modelSelection, deployModel);
        assert.include(deployTurn.message.text, ".github/workflows/deploy.yml");
        assert.include(deployTurn.message.text, "scripts/smoke-test.sh");
        assert.include(deployTurn.message.text, "Verify health endpoint after deploy.");
        assert.include(deployTurn.message.text, "v1.4.0");
        assert.include(deployTurn.message.text, "present_ship_it");

        // The owner clears the sensitive ignored file after merge. Deployment retries retirement.
        assert.isTrue(NodeFS.existsSync(localSecret));
        NodeFS.rmSync(localSecret);
        // Deploy Agent reports success via MCP tool.
        yield* boards.submitDeployResult({
          threadId: runningRelease.deployThreadId,
          status: "succeeded",
          summary: "Deployed v1.4.0 to production and passed smoke tests.",
        });
        const finalSnap = yield* boards.snapshot(projectId);
        const deployed = finalSnap.recentReleases.find(
          (entry) => entry.releaseId === shipped.releaseId,
        );
        assert.strictEqual(deployed?.deployStatus, "succeeded");
        assert.isFalse(NodeFS.existsSync(item.worktreePath!));
        assert.strictEqual(
          deployed?.deploySummary,
          "Deployed v1.4.0 to production and passed smoke tests.",
        );
        assert.strictEqual(deployed?.deployError, null);
        assert.ok(deployed?.deployCompletedAt);

        // Clearing deploy configuration cleanly disables deploy.
        const cleared = yield* boards.updateBoard({
          projectId,
          deployMode: "manual",
          deployWorkflowFiles: [],
          deployPrompt: null,
          deployModelSelection: null,
        });
        assert.deepStrictEqual(cleared.board.deployWorkflowFiles, []);
        assert.strictEqual(cleared.board.deployPrompt, null);
        assert.strictEqual(cleared.board.deployModelSelection, null);
      }).pipe(
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(repo, { recursive: true, force: true }))),
        Effect.provide(makeLayer(world, { realGit: true })),
      );
    },
  );

  it.effect(
    "auto-deploys after shipping, acknowledges failed deploys, and alerts again when a retry fails",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-deploy-auto-"));
      const repo = NodePath.join(scratch, "repo");
      NodeFS.mkdirSync(repo);
      const git = (cwd: string, ...args: Array<string>) => {
        const result = runGit(cwd, args);
        if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
        return result.stdout.trim();
      };
      git(repo, "init", "--initial-branch=main");
      git(repo, "config", "user.name", "Test Author");
      git(repo, "config", "user.email", "work@example.com");
      git(repo, "config", "commit.gpgsign", "false");
      NodeFS.writeFileSync(NodePath.join(repo, "app.txt"), "one\n");
      git(repo, "add", "--all");
      git(repo, "commit", "--message", "initial");
      world.workspaceRoot = repo;

      return Effect.gen(function* () {
        const boards = yield* setUp;
        yield* boards.updateBoard({
          projectId,
          releaseApproval: "manual",
          autoReleaseReview: false,
          deployMode: "auto",
          deployWorkflowFiles: ["scripts/deploy.sh" as VibeDeployWorkflowFile],
        });

        const item = yield* startItem(world, "Ship feature for auto deploy");
        NodeFS.writeFileSync(NodePath.join(item.worktreePath!, "app.txt"), "one\ntwo\n");
        const review = yield* handInAndOpenReview(world, item.itemId);
        yield* gradeAndSettle(world, review, passingGrades);
        const shipped = yield* boards.shipRelease({ projectId });

        const scheduler = yield* VibeScheduler;
        // First drain lands the merge and queues auto-deploy; second drain launches Deploy Agent.
        yield* scheduler.drain;
        yield* scheduler.drain;

        const runningSnap = yield* boards.snapshot(projectId);
        const runningRelease = runningSnap.recentReleases.find(
          (entry) => entry.releaseId === shipped.releaseId,
        );
        assert.ok(runningRelease?.deployThreadId);
        assert.strictEqual(runningRelease.status, "shipped");
        assert.strictEqual(runningRelease.deployStatus, "running");

        const detail = yield* boards.itemDetail(item.itemId);
        const deferral = detail.notes.find((entry) =>
          entry.text.includes("Deferred worktree cleanup because deployment was queued"),
        );
        assert.ok(deferral);
        assert.isFalse(runningSnap.notes.some((entry) => entry.noteId === deferral.noteId));
        assert.isTrue(NodeFS.existsSync(item.worktreePath!));

        // Deploy fails -> release remains shipped, error recorded, and retry works cleanly.
        const firstThreadId = runningRelease.deployThreadId;
        yield* boards.submitDeployResult({
          threadId: firstThreadId,
          status: "failed",
          summary: "Deploy script exited with code 1.",
          error: "Transient registry timeout",
        });

        const failedSnap = yield* boards.snapshot(projectId);
        const failedRelease = failedSnap.recentReleases.find(
          (entry) => entry.releaseId === shipped.releaseId,
        );
        assert.ok(failedRelease);
        assert.strictEqual(failedRelease.status, "shipped");
        assert.strictEqual(failedRelease.deployStatus, "failed");
        assert.strictEqual(failedRelease.deployError, "Transient registry timeout");

        const attempt = {
          releaseId: shipped.releaseId,
          deployCompletedAt: failedRelease.deployCompletedAt,
          deployThreadId: firstThreadId,
        };
        const before = yield* boards.overview;
        assert.strictEqual(before.boards[0]?.deployFailures?.[0]?.releaseId, shipped.releaseId);

        const acknowledged = yield* boards.acknowledgeDeployFailure(attempt);
        assert.ok(acknowledged.deployFailureAcknowledgedAt);
        assert.deepStrictEqual(acknowledged, {
          ...failedRelease,
          deployFailureAcknowledgedAt: acknowledged.deployFailureAcknowledgedAt,
        });
        assert.deepStrictEqual(yield* boards.acknowledgeDeployFailure(attempt), acknowledged);

        // Fresh reads show the persisted history and no overview alert.
        const updated = yield* boards.snapshot(projectId);
        assert.deepStrictEqual(
          updated.recentReleases.find((entry) => entry.releaseId === shipped.releaseId),
          acknowledged,
        );
        const overview = yield* boards.overview;
        assert.strictEqual(overview.boards[0]?.deployFailures, undefined);

        // Retry clears the acknowledgment and launches a fresh Deploy Agent thread.
        const queued = yield* boards.deployRelease({ releaseId: shipped.releaseId });
        assert.strictEqual(queued.deployStatus, "queued");
        assert.strictEqual(queued.deployFailureAcknowledgedAt, null);
        assert.strictEqual(queued.hasPreviousDeployAttempts, true);
        const history = yield* boards.deployAttempts({ projectId, releaseId: shipped.releaseId });
        const archived = history.attempts[0];
        assert.ok(archived);
        assert.deepStrictEqual(history.attempts, [
          {
            attemptId: archived.attemptId,
            deployStatus: "failed",
            deployThreadId: firstThreadId,
            deploySummary: failedRelease.deploySummary,
            deployError: failedRelease.deployError,
            deployStartedAt: failedRelease.deployStartedAt,
            deployCompletedAt: failedRelease.deployCompletedAt,
            deployFailureAcknowledgedAt: acknowledged.deployFailureAcknowledgedAt,
            // The archived attempt keeps how its drain ended: off, nothing running.
            deployDrain: {
              state: "off",
              minutes: 0,
              startedAt: failedRelease.deployStartedAt!,
              until: null,
              entries: [],
              notifiedThreadIds: [],
            },
          },
        ]);
        assert.deepStrictEqual(
          (yield* boards.deployAttempts({
            projectId,
            releaseId: shipped.releaseId,
            beforeAttemptId: archived.attemptId,
          })).attempts,
          [],
        );
        const invalidWhileQueued = yield* Effect.flip(boards.acknowledgeDeployFailure(attempt));
        assert.strictEqual(invalidWhileQueued._tag, "VibeInvalidRequestError");
        yield* scheduler.drain;

        const retriedSnap = yield* boards.snapshot(projectId);
        const retriedRelease = retriedSnap.recentReleases.find(
          (entry) => entry.releaseId === shipped.releaseId,
        );
        assert.strictEqual(retriedRelease?.deployStatus, "running");
        assert.ok(retriedRelease?.deployThreadId);
        assert.strictEqual(retriedRelease.deployThreadId, firstThreadId);

        yield* TestClock.adjust(Duration.seconds(1));
        yield* boards.submitDeployResult({
          threadId: retriedRelease.deployThreadId,
          status: "failed",
          summary: "New attempt failed.",
        });
        const stale = yield* Effect.flip(boards.acknowledgeDeployFailure(attempt));
        assert.strictEqual(stale._tag, "VibeInvalidRequestError");
        const newFailure = yield* boards.overview;
        assert.strictEqual(newFailure.boards[0]?.deployFailures?.[0]?.error, "New attempt failed.");
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
        Effect.provide(makeLayer(world, { realGit: true })),
      );
    },
  );

  it.effect(
    "serializes concurrent deploys per project, falls back to Release model, handles reportProgress, stall retries, nudge-then-fail, incomplete resume, and symlink rejection",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-deploy-edge-"));
      const repo = NodePath.join(scratch, "repo");
      const outside = NodePath.join(scratch, "outside.sh");
      NodeFS.mkdirSync(repo);
      NodeFS.writeFileSync(outside, "echo escape\n");
      const git = (cwd: string, ...args: Array<string>) => {
        const result = runGit(cwd, args);
        if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
        return result.stdout.trim();
      };
      git(repo, "init", "--initial-branch=main");
      git(repo, "config", "user.name", "Test Author");
      git(repo, "config", "user.email", "work@example.com");
      git(repo, "config", "commit.gpgsign", "false");
      NodeFS.writeFileSync(NodePath.join(repo, "app.txt"), "one\n");
      NodeFS.symlinkSync(outside, NodePath.join(repo, "escape.sh"));
      git(repo, "add", "app.txt");
      git(repo, "commit", "--message", "initial");
      world.workspaceRoot = repo;

      return Effect.gen(function* () {
        const boards = yield* setUp;
        // Symlink pointing outside workspaceRoot is rejected.
        const symlinkErr = yield* boards
          .updateBoard({
            projectId,
            deployWorkflowFiles: ["escape.sh" as VibeDeployWorkflowFile],
          })
          .pipe(Effect.result);
        assert.strictEqual(symlinkErr._tag, "Failure");

        const releaseFallbackModel: ModelSelection = {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
        };
        yield* boards.updateBoard({
          projectId,
          releaseApproval: "manual",
          autoReleaseReview: false,
          releaseModelSelection: releaseFallbackModel,
          deployMode: "manual",
          deployWorkflowFiles: ["scripts/deploy.sh" as VibeDeployWorkflowFile],
          deployPrompt: "Run deploy verification.",
          deployModelSelection: null,
        });

        // Ship two separate releases so we can test per-project deploy serialization.
        const item1 = yield* startItem(world, "Release 1");
        NodeFS.writeFileSync(NodePath.join(item1.worktreePath!, "app.txt"), "one\ntwo\n");
        const r1 = yield* handInAndOpenReview(world, item1.itemId);
        yield* gradeAndSettle(world, r1, passingGrades);
        const ship1 = yield* boards.shipRelease({ projectId, releaseVersion: "v1.0.0" });
        const scheduler = yield* VibeScheduler;
        yield* scheduler.drain;

        const item2 = yield* startItem(world, "Release 2");
        NodeFS.writeFileSync(NodePath.join(item2.worktreePath!, "app.txt"), "one\ntwo\nthree\n");
        const r2 = yield* handInAndOpenReview(world, item2.itemId);
        yield* gradeAndSettle(world, r2, passingGrades);
        const ship2 = yield* boards.shipRelease({ projectId, releaseVersion: "v1.0.1" });
        yield* scheduler.drain;

        // Launch Release 1, then queue Release 2 while Release 1 is running -> Release 2 stays queued until Release 1 finishes.
        yield* boards.deployRelease({ releaseId: ship1.releaseId });
        yield* scheduler.drain;
        yield* boards.deployRelease({ releaseId: ship2.releaseId });
        yield* scheduler.drain;

        const snapDuring = yield* boards.snapshot(projectId);
        const rel1Running = snapDuring.recentReleases.find((e) => e.releaseId === ship1.releaseId);
        const rel2Queued = snapDuring.recentReleases.find((e) => e.releaseId === ship2.releaseId);
        assert.strictEqual(rel1Running?.deployStatus, "running");
        assert.ok(rel1Running?.deployThreadId);
        assert.strictEqual(rel2Queued?.deployStatus, "queued");
        assert.strictEqual(rel2Queued?.deployThreadId, null);

        // Fallback model matches releaseModelSelection when deployModelSelection is null.
        const firstDeployTurn = world.commands.find(
          (c) => c.type === "thread.turn.start" && c.threadId === rel1Running.deployThreadId,
        );
        assert.ok(firstDeployTurn && firstDeployTurn.type === "thread.turn.start");
        assert.deepStrictEqual(firstDeployTurn.modelSelection, releaseFallbackModel);

        // Deploy Agent calling vibe_report_progress updates deploySummary without failing.
        yield* boards.reportProgress({
          threadId: rel1Running.deployThreadId,
          text: "Running database migrations…",
        });
        const progressSnap = yield* boards.snapshot(projectId);
        assert.strictEqual(
          progressSnap.recentReleases.find((e) => e.releaseId === ship1.releaseId)?.deploySummary,
          "Running database migrations…",
        );

        // Simulate stall (not-started) past VIBE_PROMPT_START_STALL_MS -> retries with FULL deploy prompt.
        yield* TestClock.adjust(Duration.millis(VIBE_PROMPT_START_STALL_MS + 1_000));
        yield* scheduler.drain;
        const retryTurns = world.commands.filter(
          (c) => c.type === "thread.turn.start" && c.threadId === rel1Running.deployThreadId,
        );
        assert.strictEqual(retryTurns.length, 2);
        const retryTurn = retryTurns[1];
        assert.ok(retryTurn && retryTurn.type === "thread.turn.start");
        assert.include(retryTurn.message.text, "scripts/deploy.sh");
        assert.include(retryTurn.message.text, "Run deploy verification.");

        // Complete without submitting -> nudges once, then fails on second completion without submit.
        yield* settleTurn(world, {
          threadId: rel1Running.deployThreadId,
          messageId: retryTurn.message.messageId,
          state: "completed",
        });
        yield* drainSettled;
        const nudgeTurns = world.commands.filter(
          (c) => c.type === "thread.turn.start" && c.threadId === rel1Running.deployThreadId,
        );
        assert.strictEqual(nudgeTurns.length, 3);
        const nudgeTurn = nudgeTurns[2];
        assert.ok(nudgeTurn && nudgeTurn.type === "thread.turn.start");
        yield* settleTurn(world, {
          threadId: rel1Running.deployThreadId,
          messageId: nudgeTurn.message.messageId,
          state: "completed",
        });
        yield* drainSettled;

        // Release 1 failed -> Release 2 now launches automatically on next drain!
        yield* scheduler.drain;
        const snapAfterFail = yield* boards.snapshot(projectId);
        const rel1Failed = snapAfterFail.recentReleases.find(
          (e) => e.releaseId === ship1.releaseId,
        );
        const rel2Running = snapAfterFail.recentReleases.find(
          (e) => e.releaseId === ship2.releaseId,
        );
        assert.strictEqual(rel1Failed?.deployStatus, "failed");
        assert.strictEqual(rel2Running?.deployStatus, "running");
        assert.ok(rel2Running?.deployThreadId);

        // Deleting the deploy thread fails Release 2 cleanly.
        world.shells.delete(rel2Running.deployThreadId);
        yield* scheduler.drain;
        const snapDeleted = yield* boards.snapshot(projectId);
        const rel2Deleted = snapDeleted.recentReleases.find((e) => e.releaseId === ship2.releaseId);
        assert.strictEqual(rel2Deleted?.deployStatus, "failed");
        assert.include(rel2Deleted?.deployError ?? "", "deleted");
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
        Effect.provide(makeLayer(world, { realGit: true })),
      );
    },
  );

  it.effect("replaces deploy alerts across pending, queued, running and completed states", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const store = yield* VibeStore;
      yield* boards.updateBoard({ projectId, deployMode: "manual" });
      const old = {
        ...makeInitialReleaseRecord({
          projectId,
          releaseId: VibeReleaseId.make("old"),
          workspaceRoot: "/repo",
          status: "shipped",
          baseBranch: "main",
          releaseVersion: null,
          autoApproved: true,
          itemIds: [],
          itemTitles: [],
          landedCommits: [],
          createdAt: "2026-12-01T10:00:00Z",
          shippedAt: "2026-12-01T11:00:00Z",
        }),
        deployStatus: "failed" as const,
        deployError: "Original error",
        deploySummary: "Original log",
      };
      const replacement = {
        ...old,
        releaseId: VibeReleaseId.make("replacement"),
        createdAt: "2026-12-01T12:00:00Z",
        shippedAt: null,
        status: "shipping" as const,
        deployStatus: null,
        deployError: null,
        deploySummary: null,
      };
      const check = Effect.fn("checkAlerts")(function* (ids: string[]) {
        const snapshot = yield* boards.snapshot(projectId);
        assert.strictEqual(snapshot.failedDeployCount, ids.length);
        const overview = yield* boards.overview;
        assert.deepStrictEqual(
          overview.boards
            .find((b) => b.projectId === projectId)
            ?.deployFailures?.map((f) => f.releaseId) ?? [],
          ids,
        );
        const page = yield* boards.releaseHistory({ projectId, failuresOnly: true });
        assert.deepStrictEqual(
          page.releases.map((r) => r.releaseId),
          ids,
        );
      });
      yield* check([]);
      yield* store.insertRelease(old);
      yield* store.insertRelease(replacement);
      yield* check(["old"]);
      yield* store.saveRelease({
        ...replacement,
        deployExecution: {
          deployQueuePolicy: "every" as const,
          autoDeploySettleMinutes: 0,
          identity: "test",
          modelSelection: model,
          workflowFiles: [],
          customPrompt: "Deploy",
        },
      });
      yield* check([]);
      // Disarming before ship leaves no replacement.
      yield* store.saveRelease(replacement);
      yield* check(["old"]);
      const shipped = {
        ...replacement,
        status: "shipped" as const,
        shippedAt: replacement.createdAt,
      };
      for (const deployStatus of ["queued", "running"] as const) {
        yield* store.saveRelease({ ...shipped, deployStatus });
        yield* check([]);
      }
      yield* store.saveRelease({ ...shipped, deployStatus: "failed", deployError: "New failure" });
      yield* check(["replacement"]);
      const history = yield* boards.releaseHistory({ projectId });
      assert.strictEqual(history.releases[0]?.deployError, "New failure");
      assert.strictEqual(history.releases[1]?.deployFailureSuperseded, true);
      assert.strictEqual(history.releases[1]?.deployError, old.deployError);
      assert.strictEqual(history.releases[1]?.deploySummary, old.deploySummary);
      assert.isNull(history.releases[1]?.deployFailureAcknowledgedAt);
      yield* store.saveRelease({
        ...shipped,
        deployStatus: "failed",
        deployFailureAcknowledgedAt: shipped.createdAt,
      });
      yield* check([]);
      yield* store.insertRelease({
        ...shipped,
        releaseId: VibeReleaseId.make("undeployed"),
        createdAt: "2026-12-02T12:00:00Z",
        shippedAt: "2026-12-02T12:00:00Z",
      });
      yield* store.pruneOldReleases(projectId, 1);
      yield* check([]);
      yield* store.saveRelease({ ...shipped, deployStatus: "succeeded" });
      yield* check([]);
    }).pipe(Effect.provide(makeLayer(world)));
  });

  it.effect(
    "isolates deploy alerts by project, workspace and branch and respects release order",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const store = yield* VibeStore;
        yield* boards.updateBoard({ projectId, deployMode: "manual" });
        const failed = {
          ...makeInitialReleaseRecord({
            projectId,
            releaseId: VibeReleaseId.make("failed"),
            workspaceRoot: "D:/repo",
            status: "shipped",
            baseBranch: "main",
            releaseVersion: null,
            autoApproved: true,
            itemIds: [],
            itemTitles: [],
            landedCommits: [],
            createdAt: "2026-12-01T10:00:00Z",
            shippedAt: "2026-12-01T11:00:00Z",
          }),
          deployStatus: "failed" as const,
        };
        yield* store.insertRelease(failed);
        const newer = {
          ...failed,
          shippedAt: "2026-12-01T12:00:00Z",
          deployStatus: "succeeded" as const,
        };
        for (const [index, changes] of [
          { workspaceRoot: "D:/other" },
          { baseBranch: "staging" },
          { baseBranch: null },
          { projectId: ProjectId.make("different") },
          { deployStatus: null },
          { shippedAt: "2026-12-01T10:30:00Z" },
        ].entries()) {
          yield* store.insertRelease({
            ...newer,
            ...changes,
            releaseId: VibeReleaseId.make("other-" + index),
          });
        }
        assert.strictEqual((yield* boards.snapshot(projectId)).failedDeployCount, 1);
        yield* store.insertRelease({
          ...newer,
          workspaceRoot: "d:\\repo",
          releaseId: VibeReleaseId.make("same"),
        });
        assert.strictEqual((yield* boards.snapshot(projectId)).failedDeployCount, 0);
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "rejects deploying releases older than the latest deployed release on the same branch while allowing redeploy, newer releases, and other branches",
    () => {
      const scratch = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-superseded-")),
      );
      const repoDir = NodePath.join(scratch, "repo");
      makeRepository(repoDir);
      const world = { ...newWorld(), workspaceRoot: repoDir };
      return Effect.gen(function* () {
        yield* setUp;
        const boards = yield* VibeBoards;
        const store = yield* VibeStore;
        yield* boards.updateBoard({
          projectId,
          deployMode: "manual",
          deployPrompt: "Deploy to production.",
        });

        const makeRelease = (
          id: string,
          version: string,
          timestamp: string,
          options: {
            readonly baseBranch?: string | null;
            readonly deployStatus?: "succeeded" | "failed" | null;
          } = {},
        ) => ({
          ...makeInitialReleaseRecord({
            releaseId: VibeReleaseId.make(id),
            projectId,
            baseBranch: options.baseBranch === undefined ? "main" : options.baseBranch,
            releaseVersion: version as never,
            status: "shipped",
            autoApproved: true,
            itemIds: [],
            itemTitles: [`Item for ${version}`],
            landedCommits: [],
            createdAt: timestamp,
            shippedAt: timestamp,
          }),
          deployStatus: options.deployStatus ?? null,
        });

        // Older releases on main (awaiting deploy, previously failed, previously succeeded)
        const olderAwaiting = makeRelease("rel-1", "v1.0.1", "2026-12-10T14:00:00.000Z");
        const olderFailed = makeRelease("rel-2", "v1.0.2", "2026-12-10T14:30:00.000Z", {
          deployStatus: "failed",
        });
        const olderDeployed = makeRelease("rel-3", "v1.0.3", "2026-12-10T15:00:00.000Z", {
          deployStatus: "succeeded",
        });
        // Latest deployed release on main
        const latestDeployed = makeRelease("rel-4", "v1.0.4", "2026-12-10T15:30:00.000Z", {
          deployStatus: "succeeded",
        });
        // Newer release on main (not yet deployed)
        const newerAwaiting = makeRelease("rel-5", "v1.0.5", "2026-12-10T16:00:00.000Z");
        // Older release on a different branch
        const stagingOlder = makeRelease("rel-6", "v1.0.0-staging", "2026-12-10T13:00:00.000Z", {
          baseBranch: "staging",
        });

        for (const release of [
          olderAwaiting,
          olderFailed,
          olderDeployed,
          latestDeployed,
          newerAwaiting,
          stagingOlder,
        ]) {
          yield* store.insertRelease(release);
        }

        // Deploying any release older than latestDeployed on main fails with VibeInvalidRequestError.
        for (const older of [olderAwaiting, olderFailed, olderDeployed]) {
          const err = yield* Effect.flip(boards.deployRelease({ releaseId: older.releaseId }));
          assert.strictEqual(err._tag, "VibeInvalidRequestError");
          assert.include(err.detail, "v1.0.4");
        }

        // Deploying a release on a different branch is unaffected.
        const queuedStaging = yield* boards.deployRelease({ releaseId: stagingOlder.releaseId });
        assert.strictEqual(queuedStaging.deployStatus, "queued");

        // Redeploying the latest deployed release itself is still allowed.
        const queuedRedeploy = yield* boards.deployRelease({
          releaseId: latestDeployed.releaseId,
        });
        assert.strictEqual(queuedRedeploy.deployStatus, "queued");
        assert.strictEqual(queuedRedeploy.supersededByDeploy, false);

        // Even while latestDeployed is redeploying (queued -> running -> failed), older releases remain blocked and superseded!
        const stillBlockedWhileQueued = yield* Effect.flip(
          boards.deployRelease({ releaseId: olderAwaiting.releaseId }),
        );
        assert.strictEqual(stillBlockedWhileQueued._tag, "VibeInvalidRequestError");
        assert.include(stillBlockedWhileQueued.detail, "v1.0.4");

        // Snapshot, releaseHistory, and releasePreview all report authoritative supersededByDeploy.
        const snapDuringRedeploy = yield* boards.snapshot(projectId);
        assert.strictEqual(
          snapDuringRedeploy.recentReleases.find((r) => r.releaseId === olderAwaiting.releaseId)
            ?.supersededByDeploy,
          true,
        );
        assert.strictEqual(
          snapDuringRedeploy.recentReleases.find((r) => r.releaseId === latestDeployed.releaseId)
            ?.supersededByDeploy,
          false,
        );
        assert.strictEqual(
          snapDuringRedeploy.recentReleases.find((r) => r.releaseId === newerAwaiting.releaseId)
            ?.supersededByDeploy,
          false,
        );
        assert.strictEqual(
          snapDuringRedeploy.recentReleases.find((r) => r.releaseId === stagingOlder.releaseId)
            ?.supersededByDeploy,
          false,
        );

        // Deploying a release newer than latestDeployed succeeds while latestDeployed is queued,
        // and retires that redeploy at once: only the newest release waits in line.
        const queuedNewer = yield* boards.deployRelease({ releaseId: newerAwaiting.releaseId });
        assert.strictEqual(queuedNewer.deployStatus, "queued");
        const retiredRedeploy = Option.getOrThrow(
          yield* store.getRelease(latestDeployed.releaseId),
        );
        assert.isNull(retiredRedeploy.deployStatus);
        assert.strictEqual(retiredRedeploy.deploySupersededBy, "v1.0.5");
        assert.strictEqual(
          Option.getOrThrow(yield* store.getRelease(stagingOlder.releaseId)).deployStatus,
          "queued",
        );

        // Even if the redeploy fails, the archived succeeded attempt preserves the high-water mark.
        yield* store.saveRelease({
          ...Option.getOrUndefined(yield* store.getRelease(latestDeployed.releaseId))!,
          deployStatus: "failed",
          deployError: "Transient timeout",
        });
        const stillBlockedAfterFailedRedeploy = yield* Effect.flip(
          boards.deployRelease({ releaseId: olderAwaiting.releaseId }),
        );
        assert.strictEqual(stillBlockedAfterFailedRedeploy._tag, "VibeInvalidRequestError");
        assert.include(stillBlockedAfterFailedRedeploy.detail, "v1.0.4");

        // Older release with baseBranch: null resolves via scoped workspaceSettings.targetBranch (even when set to a non-default branch).
        yield* boards.updateBoard({ projectId, targetBranch: "release/v2" });
        const deployedReleaseV2 = makeRelease(
          "rel-v2-deployed",
          "v2.0.0-r2",
          "2026-12-10T15:30:00.000Z",
          {
            baseBranch: "release/v2",
            deployStatus: "succeeded",
          },
        );
        const olderNullBranch = {
          ...makeRelease("rel-null-branch", "v1.0.0", "2026-12-10T12:00:00Z", {
            baseBranch: null,
          }),
          shippedAt: null,
        };
        yield* store.insertRelease(deployedReleaseV2);
        yield* store.insertRelease(olderNullBranch);
        const nullBranchErr = yield* Effect.flip(
          boards.deployRelease({ releaseId: olderNullBranch.releaseId }),
        );
        assert.strictEqual(nullBranchErr._tag, "VibeInvalidRequestError");
        assert.include(nullBranchErr.detail, "v2.0.0-r2");

        // Push 22 newer undeployed releases so latestDeployed falls outside the 20-item recentReleases window.
        for (let i = 1; i <= 22; i++) {
          const ts = `2026-12-10T17:${String(i).padStart(2, "0")}:00.000Z`;
          yield* store.insertRelease(makeRelease(`rel-extra-${i}`, `v2.0.${i}`, ts));
        }
        // Superseded failures leave the alert list even outside the recent window.
        const failuresPage = yield* boards.releaseHistory({ projectId, failuresOnly: true });
        assert.deepStrictEqual(failuresPage.releases, []);
        const olderPreview = yield* boards.releasePreview(projectId, olderFailed.releaseId);
        assert.strictEqual(olderPreview.focusedRelease?.supersededByDeploy, true);
        assert.strictEqual(olderPreview.focusedRelease?.deployFailureSuperseded, true);
        const focusedPreview = yield* boards.releasePreview(projectId, olderAwaiting.releaseId);
        assert.strictEqual(focusedPreview.focusedRelease?.supersededByDeploy, true);

        // Even after deploy instructions are cleared, superseded rejection takes precedence over missing deploy config.
        yield* boards.updateBoard({ projectId, deployWorkflowFiles: [], deployPrompt: null });
        const supersededAfterClear = yield* Effect.flip(
          boards.deployRelease({ releaseId: olderAwaiting.releaseId }),
        );
        assert.strictEqual(supersededAfterClear._tag, "VibeInvalidRequestError");
        assert.include(supersededAfterClear.detail, "older than the latest deployed merge");
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
        Effect.provide(makeLayer(world, { realGit: true })),
      );
    },
  );

  it.effect(
    "blocks queueing an older release while a newer deploy is active and retires an older queued deploy as soon as a newer one queues",
    () => {
      const scratch = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-superseded-race-")),
      );
      const world = { ...newWorld(), workspaceRoot: scratch };
      return Effect.gen(function* () {
        yield* setUp;
        const boards = yield* VibeBoards;
        const store = yield* VibeStore;
        const scheduler = yield* VibeScheduler;
        yield* boards.updateBoard({
          projectId,
          deployMode: "manual",
          deployPrompt: "Deploy to production.",
        });

        const older = makeInitialReleaseRecord({
          releaseId: VibeReleaseId.make("rel-race-1"),
          projectId,
          baseBranch: "main",
          releaseVersion: "v1.0.1" as never,
          status: "shipped",
          autoApproved: true,
          itemIds: [],
          itemTitles: ["Older item"],
          landedCommits: [],
          createdAt: "2026-12-10T14:00:00.000Z",
          shippedAt: "2026-12-10T14:01:00.000Z",
        });
        const newer = makeInitialReleaseRecord({
          releaseId: VibeReleaseId.make("rel-race-2"),
          projectId,
          baseBranch: "main",
          releaseVersion: "v1.0.2" as never,
          status: "shipped",
          autoApproved: true,
          itemIds: [],
          itemTitles: ["Newer item"],
          landedCommits: [],
          createdAt: "2026-12-10T15:00:00.000Z",
          shippedAt: "2026-12-10T15:01:00.000Z",
        });
        yield* store.insertRelease(older);
        yield* store.insertRelease(newer);

        // Queue older first, then newer before draining: the newer deploy runs later from the
        // branch head, so queueing it retires older at once and only one release waits in line.
        yield* boards.deployRelease({ releaseId: older.releaseId });
        yield* boards.deployRelease({ releaseId: newer.releaseId });
        const snapBothQueued = yield* boards.snapshot(projectId);
        assert.strictEqual(snapBothQueued.activeDeployCount, 1);
        const olderEntry = snapBothQueued.recentReleases.find(
          (r) => r.releaseId === older.releaseId,
        );
        assert.isNull(olderEntry?.deployStatus);
        assert.strictEqual(olderEntry?.deploySupersededBy, "v1.0.2");
        assert.isTrue(olderEntry?.supersededByDeploy);
        assert.isFalse(olderEntry?.blockedByNewerDeploy);
        assert.strictEqual(
          snapBothQueued.recentReleases.find((r) => r.releaseId === newer.releaseId)
            ?.blockedByNewerDeploy,
          false,
        );
        yield* scheduler.drain;

        const newerAfterDrain = Option.getOrUndefined(yield* store.getRelease(newer.releaseId));
        const olderWhileNewerRuns = Option.getOrUndefined(yield* store.getRelease(older.releaseId));
        assert.strictEqual(newerAfterDrain?.deployStatus, "running");
        assert.ok(newerAfterDrain?.deployThreadId);
        assert.strictEqual(olderWhileNewerRuns?.deployStatus, null);
        assert.strictEqual(olderWhileNewerRuns?.deployThreadId, null);

        // Older stays retired after newer succeeds, even while paused.
        yield* boards.submitDeployResult({
          threadId: newerAfterDrain.deployThreadId,
          status: "succeeded",
          summary: "Newer deployed cleanly.",
        });
        yield* boards.updateBoard({ projectId, status: "paused" });
        yield* scheduler.drain;

        const olderAfter = Option.getOrUndefined(yield* store.getRelease(older.releaseId));
        assert.strictEqual(olderAfter?.deployStatus, null);
        assert.strictEqual(olderAfter?.deployExecution, null);
        assert.strictEqual(olderAfter?.deployThreadId, null);

        // Legacy recovery edge case: deployExecution !== null && workspaceRoot === null with an existing thread
        // clears deployStatus without spinning and preserves the existing deployThreadId link.
        const priorThreadId = ThreadId.make("vibe-deploy:prior-thread");
        yield* store.saveRelease({
          ...olderAfter!,
          workspaceRoot: null,
          deployExecution: newerAfterDrain.deployExecution ?? null,
          deployStatus: "running",
          deployThreadId: priorThreadId,
        });
        yield* scheduler.drain;
        const olderAfterLegacyRecovery = Option.getOrUndefined(
          yield* store.getRelease(older.releaseId),
        );
        assert.strictEqual(olderAfterLegacyRecovery?.deployStatus, null);
        assert.strictEqual(olderAfterLegacyRecovery?.deployExecution, null);
        assert.strictEqual(olderAfterLegacyRecovery?.deployThreadId, priorThreadId);

        // An in-flight "shipping" release (created earlier, shippedAt: null) is never marked superseded or blockedByNewerDeploy.
        const stillShipping = makeInitialReleaseRecord({
          releaseId: VibeReleaseId.make("rel-still-shipping"),
          projectId,
          baseBranch: "main",
          releaseVersion: "v1.0.3-rc" as never,
          status: "shipping",
          autoApproved: true,
          itemIds: [],
          itemTitles: ["Still shipping"],
          landedCommits: [],
          createdAt: "2026-12-10T13:00:00.000Z",
          shippedAt: null,
        });
        yield* store.insertRelease(stillShipping);
        const snapWithShipping = yield* boards.snapshot(projectId);
        const shippingEntry = snapWithShipping.recentReleases.find(
          (r) => r.releaseId === stillShipping.releaseId,
        );
        assert.strictEqual(shippingEntry?.supersededByDeploy, false);
        assert.strictEqual(shippingEntry?.blockedByNewerDeploy, false);

        // Equal-instant ISO format tie-breaking in SQLite matches JS compareVibeReleaseOrder (Z vs .000Z falls through to release_id DESC).
        yield* store.insertRelease({
          ...makeInitialReleaseRecord({
            releaseId: VibeReleaseId.make("rel-tie-a"),
            projectId,
            baseBranch: "tie-branch",
            releaseVersion: "v1.0.0-a" as never,
            status: "shipped",
            autoApproved: true,
            itemIds: [],
            itemTitles: ["Tie A"],
            landedCommits: [],
            createdAt: "2026-12-10T15:00:00Z",
            shippedAt: "2026-12-10T15:00:00Z",
          }),
          deployStatus: "succeeded",
        });
        yield* store.insertRelease({
          ...makeInitialReleaseRecord({
            releaseId: VibeReleaseId.make("rel-tie-b"),
            projectId,
            baseBranch: "tie-branch",
            releaseVersion: "v1.0.0-b" as never,
            status: "shipped",
            autoApproved: true,
            itemIds: [],
            itemTitles: ["Tie B"],
            landedCommits: [],
            createdAt: "2026-12-10T15:00:00.000Z",
            shippedAt: "2026-12-10T15:00:00.000Z",
          }),
          deployStatus: "succeeded",
        });
        const latestDeployed = yield* store.listLatestDeployedReleases(projectId);
        const tieWinner = latestDeployed.find((r) => r.baseBranch === "tie-branch");
        assert.strictEqual(tieWinner?.releaseId, VibeReleaseId.make("rel-tie-b"));

        const snap = yield* boards.snapshot(projectId);
        assert.strictEqual(snap.failedDeployCount, 0);
        assert.strictEqual(snap.deployHolds?.length ?? 0, 0);

        // Cross-workspace isolation: deploying repo A main or standalone workspace A must not supersede repo B main or standalone workspace B.
        yield* store.insertRelease({
          ...makeInitialReleaseRecord({
            releaseId: VibeReleaseId.make("rel-repo-a-deployed"),
            projectId,
            workspaceRoot: "/Users/me/repo-a",
            baseBranch: "main",
            releaseVersion: "v2.0.0" as never,
            status: "shipped",
            autoApproved: true,
            itemIds: [],
            itemTitles: ["Repo A"],
            landedCommits: [],
            createdAt: "2026-12-10T18:00:00.000Z",
            shippedAt: "2026-12-10T18:01:00.000Z",
          }),
          deployStatus: "succeeded",
        });
        yield* store.insertRelease(
          makeInitialReleaseRecord({
            releaseId: VibeReleaseId.make("rel-repo-b-older"),
            projectId,
            workspaceRoot: "/Users/me/repo-b",
            baseBranch: "main",
            releaseVersion: "v1.0.0" as never,
            status: "shipped",
            autoApproved: true,
            itemIds: [],
            itemTitles: ["Repo B"],
            landedCommits: [],
            createdAt: "2026-12-10T17:00:00.000Z",
            shippedAt: "2026-12-10T17:01:00.000Z",
          }),
        );
        yield* store.insertRelease({
          ...makeInitialReleaseRecord({
            releaseId: VibeReleaseId.make("rel-site-a-deployed"),
            projectId,
            workspaceRoot: "/Users/me/site-a",
            baseBranch: null,
            releaseVersion: null,
            status: "shipped",
            autoApproved: false,
            itemIds: [],
            itemTitles: [],
            landedCommits: [],
            createdAt: "2026-12-10T18:00:00.000Z",
            shippedAt: "2026-12-10T18:01:00.000Z",
          }),
          deployStatus: "succeeded",
        });
        yield* store.insertRelease(
          makeInitialReleaseRecord({
            releaseId: VibeReleaseId.make("rel-site-b-older"),
            projectId,
            workspaceRoot: "/Users/me/site-b",
            baseBranch: null,
            releaseVersion: null,
            status: "shipped",
            autoApproved: false,
            itemIds: [],
            itemTitles: [],
            landedCommits: [],
            createdAt: "2026-12-10T17:00:00.000Z",
            shippedAt: "2026-12-10T17:01:00.000Z",
          }),
        );
        const crossWorkspaceSnap = yield* boards.snapshot(projectId);
        assert.strictEqual(
          crossWorkspaceSnap.recentReleases.find(
            (r) => r.releaseId === VibeReleaseId.make("rel-repo-b-older"),
          )?.supersededByDeploy,
          false,
        );
        assert.strictEqual(
          crossWorkspaceSnap.recentReleases.find(
            (r) => r.releaseId === VibeReleaseId.make("rel-site-b-older"),
          )?.supersededByDeploy,
          false,
        );

        // Explicit-workspace standalone deploy on the original project root (baseBranch: null) is NOT conflated
        // with Git main releases even when a legacy (workspaceRoot: null, baseBranch: null) row is present.
        const rootStandaloneOlder = makeInitialReleaseRecord({
          releaseId: VibeReleaseId.make("rel-root-standalone-older"),
          projectId,
          workspaceRoot: scratch,
          baseBranch: null,
          releaseVersion: null,
          status: "shipped",
          autoApproved: false,
          itemIds: [],
          itemTitles: [],
          landedCommits: [],
          createdAt: "2026-12-10T11:00:00.000Z",
          shippedAt: "2026-12-10T11:01:00.000Z",
        });
        yield* store.insertRelease(rootStandaloneOlder);
        const snapWithRootStandalone = yield* boards.snapshot(projectId);
        assert.strictEqual(
          snapWithRootStandalone.recentReleases.find(
            (r) => r.releaseId === rootStandaloneOlder.releaseId,
          )?.supersededByDeploy,
          false,
        );
        const queuedStandalone = yield* boards.deployRelease({
          releaseId: rootStandaloneOlder.releaseId,
        });
        assert.strictEqual(queuedStandalone.deployStatus, "queued");
        // Clean up queued standalone so it doesn't interfere with subsequent assertions.
        yield* store.saveRelease(rootStandaloneOlder);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
        Effect.provide(makeLayer(world)),
      );
    },
  );

  it.effect(
    "stepDeploy re-checks superseding, queue order, and paused status under lock and settles orphan threads on TOCTOU races",
    () => {
      const scratch = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-deploy-toctou-")),
      );
      const world = newWorld();
      world.workspaceRoot = scratch;
      return Effect.gen(function* () {
        yield* runMigrations();
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;

        yield* boards.updateBoard({
          projectId,
          deployMode: "manual",
          deployPrompt: "Deploy to production.",
          deployModelSelection: model,
        });

        const makeRelease = (id: string, ts: string) =>
          makeInitialReleaseRecord({
            releaseId: VibeReleaseId.make(id),
            projectId,
            workspaceRoot: scratch,
            baseBranch: "main",
            releaseVersion: id as never,
            status: "shipped",
            autoApproved: true,
            itemIds: [],
            itemTitles: [id],
            landedCommits: [],
            createdAt: ts,
            shippedAt: ts,
          });

        // 1. TOCTOU: newer release finishes deploying while older release is creating its deploy thread.
        const older1 = makeRelease("rel-toctou-1", "2026-12-10T10:00:00.000Z");
        const newer1 = makeRelease("rel-toctou-2", "2026-12-10T11:00:00.000Z");
        yield* store.insertRelease(older1);
        yield* store.insertRelease(newer1);
        yield* boards.deployRelease({ releaseId: older1.releaseId });

        let raceThreadId: ThreadId | null = null;
        world.onThreadCreate = (threadId) =>
          Effect.gen(function* () {
            raceThreadId = threadId;
            world.onThreadCreate = undefined;
            yield* store.saveRelease({
              ...newer1,
              deployStatus: "succeeded",
              deployCompletedAt: "2026-12-10T11:05:00.000Z",
            });
          }).pipe(Effect.orDie);
        yield* scheduler.drain;

        const older1After = Option.getOrUndefined(yield* store.getRelease(older1.releaseId));
        assert.strictEqual(older1After?.deployStatus, null);
        assert.strictEqual(older1After?.deployExecution, null);
        assert.ok(raceThreadId !== null);
        assert.ok(
          world.commands.some(
            (cmd) => cmd.type === "thread.settle" && cmd.threadId === raceThreadId,
          ),
        );
        // Archive the settled orphan epoch so case 2 exercises fresh thread creation on the next epoch.
        yield* archiveThread(world, raceThreadId!);

        // 2. TOCTOU: newer release is queued while an older release is creating its deploy thread -> older retired + orphan settled.
        const older2 = makeRelease("rel-toctou-3", "2026-12-10T12:00:00.000Z");
        const newer2 = makeRelease("rel-toctou-4", "2026-12-10T13:00:00.000Z");
        yield* store.insertRelease(older2);
        yield* store.insertRelease(newer2);
        yield* boards.deployRelease({ releaseId: older2.releaseId });

        let deferredThreadId: ThreadId | null = null;
        world.onThreadCreate = (threadId) =>
          Effect.gen(function* () {
            deferredThreadId = threadId;
            world.onThreadCreate = undefined;
            yield* boards.deployRelease({ releaseId: newer2.releaseId });
          }).pipe(Effect.orDie);
        yield* scheduler.drain;

        const older2After = Option.getOrUndefined(yield* store.getRelease(older2.releaseId));
        assert.strictEqual(older2After?.deployStatus, null);
        assert.strictEqual(older2After?.deploySupersededBy, "rel-toctou-4");
        assert.strictEqual(older2After?.deployThreadId, null);
        assert.ok(deferredThreadId !== null);
        assert.ok(
          world.commands.some(
            (cmd) => cmd.type === "thread.settle" && cmd.threadId === deferredThreadId,
          ),
        );
        yield* archiveThread(world, deferredThreadId!);

        // Clear older2 & newer2 so case 3 runs cleanly.
        yield* store.saveRelease({ ...older2After!, deployStatus: null, deployExecution: null });
        const newer2Current = Option.getOrThrow(yield* store.getRelease(newer2.releaseId));
        yield* store.saveRelease({ ...newer2Current, deployStatus: null, deployExecution: null });

        // 3. TOCTOU: board is paused while release is creating its deploy thread -> deploy cancelled + orphan settled.
        const pausedRel = makeRelease("rel-toctou-5", "2026-12-10T14:00:00.000Z");
        yield* store.insertRelease(pausedRel);
        yield* boards.deployRelease({ releaseId: pausedRel.releaseId });

        let pausedThreadId: ThreadId | null = null;
        world.onThreadCreate = (threadId) =>
          Effect.gen(function* () {
            pausedThreadId = threadId;
            world.onThreadCreate = undefined;
            yield* boards.updateBoard({ projectId, status: "paused" });
          }).pipe(Effect.orDie);
        yield* scheduler.drain;

        const pausedAfter = Option.getOrUndefined(yield* store.getRelease(pausedRel.releaseId));
        assert.strictEqual(pausedAfter?.deployStatus, null);
        assert.isNull(pausedAfter?.deployError ?? null);
        assert.strictEqual(pausedAfter?.deployThreadId, null);
        assert.ok(pausedThreadId !== null);
        assert.ok(
          world.commands.some(
            (cmd) => cmd.type === "thread.settle" && cmd.threadId === pausedThreadId,
          ),
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
        Effect.provide(makeLayer(world)),
      );
    },
  );

  it.effect(
    "reuses a single project Deploy chat across sequential releases, updates model/workspace metadata, protects active shared chats from archival, and rotates on archive/turn-cap",
    () => {
      const world = newWorld();
      const scratch = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-deploy-reuse-")),
      );
      const workspaceA = NodePath.join(scratch, "ws-a");
      const workspaceB = NodePath.join(scratch, "ws-b");
      NodeFS.mkdirSync(workspaceA, { recursive: true });
      NodeFS.mkdirSync(workspaceB, { recursive: true });
      world.workspaceRoot = workspaceA;
      const altDeployModel: ModelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4-deploy-v2",
      };
      const prevMaxDeployTurns = process.env.T3CODE_VIBE_MAX_DEPLOY_THREAD_TURNS;

      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        const sql = yield* SqlClient.SqlClient;

        yield* boards.updateBoard({
          projectId,
          deployMode: "manual",
          deployPrompt: "Deploy release.",
          deployModelSelection: model,
        });

        const makeRelease = (id: string, ts: string, ws = workspaceA) =>
          makeInitialReleaseRecord({
            releaseId: VibeReleaseId.make(id),
            projectId,
            workspaceRoot: ws,
            baseBranch: "main",
            releaseVersion: id as never,
            status: "shipped",
            autoApproved: true,
            itemIds: [],
            itemTitles: [id],
            landedCommits: [],
            createdAt: ts,
            shippedAt: ts,
          });

        const canonical0 = ThreadId.make(`${VIBE_DEPLOY_THREAD_ID_PREFIX}${projectId}`);
        const rel1 = makeRelease("v1.0.1", "2026-12-10T10:00:00.000Z", workspaceA);
        const rel2 = makeRelease("v1.0.2", "2026-12-10T11:00:00.000Z", workspaceB);
        const rel3 = makeRelease("v1.0.3", "2026-12-10T12:00:00.000Z", workspaceB);
        yield* store.insertRelease(rel1);
        yield* store.insertRelease(rel2);
        yield* store.insertRelease(rel3);

        // 1. First deploy creates canonical `vibe-deploy:<projectId>` titled "Deploy chat".
        yield* boards.deployRelease({ releaseId: rel1.releaseId });
        yield* scheduler.drain;
        const r1Running = Option.getOrThrow(yield* store.getRelease(rel1.releaseId));
        assert.strictEqual(r1Running.deployThreadId, canonical0);
        assert.strictEqual(world.shells.get(canonical0)?.title, VIBE_DEPLOY_THREAD_TITLE);
        assert.strictEqual(world.shells.get(canonical0)?.worktreePath, workspaceA);

        // Canonical deploy thread is never auto-archived even if settled and old.
        const oldSettled = "2020-01-01T00:00:00.000Z";
        yield* sql`
          UPDATE projection_threads
          SET settled_override = 'settled', settled_at = ${oldSettled}
          WHERE thread_id = ${canonical0}
        `;
        const eligibleDuringRun = yield* store.listArchiveEligibleVibeThreads({
          helperSettledBeforeIso: "2026-12-10T00:00:00.000Z",
          doneSettledBeforeIso: "2026-12-10T00:00:00.000Z",
          limit: 50,
        });
        assert.notInclude(eligibleDuringRun, canonical0);

        yield* boards.submitDeployResult({
          threadId: canonical0,
          status: "succeeded",
          summary: "Deployed v1.0.1.",
        });
        assert.strictEqual(
          Option.getOrThrow(yield* store.getRelease(rel1.releaseId)).deployStatus,
          "succeeded",
        );

        // 2. Second release with a different model & deploy workspace reuses canonical0 via thread.meta.update.
        yield* boards.updateBoard({
          projectId,
          deployWorkspacePath: workspaceB,
          deployPrompt: "Deploy release.",
          deployModelSelection: altDeployModel,
        });
        yield* boards.deployRelease({ releaseId: rel2.releaseId });
        yield* scheduler.drain;

        const r2Running = Option.getOrThrow(yield* store.getRelease(rel2.releaseId));
        assert.strictEqual(r2Running.deployThreadId, canonical0);
        assert.strictEqual(
          world.commands.filter(
            (cmd) => cmd.type === "thread.create" && isVibeDeployThreadId(cmd.threadId),
          ).length,
          1,
        );
        const metaUpdate = world.commands.find(
          (cmd): cmd is Extract<OrchestrationCommand, { type: "thread.meta.update" }> =>
            cmd.type === "thread.meta.update" && cmd.threadId === canonical0,
        );
        assert.ok(metaUpdate);
        assert.deepStrictEqual(metaUpdate.modelSelection, altDeployModel);
        assert.strictEqual(metaUpdate.worktreePath, workspaceB);

        // submitDeployResult matches the currently running release (rel2), never clobbering rel1.
        yield* boards.submitDeployResult({
          threadId: canonical0,
          status: "succeeded",
          summary: "Deployed v1.0.2.",
        });
        assert.strictEqual(
          Option.getOrThrow(yield* store.getRelease(rel1.releaseId)).deploySummary,
          "Deployed v1.0.1.",
        );
        assert.strictEqual(
          Option.getOrThrow(yield* store.getRelease(rel2.releaseId)).deploySummary,
          "Deployed v1.0.2.",
        );

        // 3. Hitting turn cap (2 user turns on canonical0) archives canonical0 and rotates to :e1.
        process.env.T3CODE_VIBE_MAX_DEPLOY_THREAD_TURNS = "2";
        yield* boards.deployRelease({ releaseId: rel3.releaseId });
        yield* scheduler.drain;
        const canonical1 = ThreadId.make(`${VIBE_DEPLOY_THREAD_ID_PREFIX}${projectId}:e1`);
        const r3Running = Option.getOrThrow(yield* store.getRelease(rel3.releaseId));
        assert.strictEqual(r3Running.deployThreadId, canonical1);
        assert.strictEqual(world.shells.get(canonical1)?.title, VIBE_DEPLOY_THREAD_TITLE);
        assert.isTrue(
          world.commands.some(
            (cmd) => cmd.type === "thread.archive" && cmd.threadId === canonical0,
          ),
        );

        // Active AND idle settled rotated epoch :e1 remain protected from auto-archival,
        // while legacy per-release deploy threads stay archive-eligible once idle.
        yield* sql`
          UPDATE projection_threads
          SET settled_override = 'settled', settled_at = ${oldSettled}
          WHERE thread_id = ${canonical1}
        `;
        const legacyDeployId = ThreadId.make(`${VIBE_DEPLOY_THREAD_ID_PREFIX}rel-legacy:old1`);
        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, created_at, updated_at, settled_override, settled_at
          ) VALUES (
            ${legacyDeployId}, ${projectId}, 'Legacy deploy', ${oldSettled}, ${oldSettled}, 'settled', ${oldSettled}
          )
        `;
        const eligibleWhileE1Running = yield* store.listArchiveEligibleVibeThreads({
          helperSettledBeforeIso: "2026-12-10T00:00:00.000Z",
          doneSettledBeforeIso: "2026-12-10T00:00:00.000Z",
          limit: 50,
        });
        assert.notInclude(eligibleWhileE1Running, canonical1);
        assert.include(eligibleWhileE1Running, legacyDeployId);

        yield* boards.submitDeployResult({
          threadId: canonical1,
          status: "succeeded",
          summary: "Deployed v1.0.3.",
        });
        const eligibleAfterE1Idle = yield* store.listArchiveEligibleVibeThreads({
          helperSettledBeforeIso: "2026-12-10T00:00:00.000Z",
          doneSettledBeforeIso: "2026-12-10T00:00:00.000Z",
          limit: 50,
        });
        assert.notInclude(eligibleAfterE1Idle, canonical1);
        assert.include(eligibleAfterE1Idle, legacyDeployId);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (prevMaxDeployTurns === undefined)
              delete process.env.T3CODE_VIBE_MAX_DEPLOY_THREAD_TURNS;
            else process.env.T3CODE_VIBE_MAX_DEPLOY_THREAD_TURNS = prevMaxDeployTurns;
            NodeFS.rmSync(scratch, { recursive: true, force: true });
          }),
        ),
        Effect.provide(makeLayer(world)),
      );
    },
  );

  for (const staged of [false, true]) {
    it.effect(
      `automatically stashes only overlapping edits before landing (staged: ${staged})`,
      () =>
        withReviewerEditRepo((world) =>
          Effect.gen(function* () {
            const boards = yield* setUp;
            yield* boards.updateBoard({
              projectId,
              releaseApproval: "auto",
              autoReleaseReview: false,
            });
            const repo = world.workspaceRoot;
            NodeFS.writeFileSync(NodePath.join(repo, "other.txt"), "base");
            gitOutput(repo, "add", "other.txt");
            gitOutput(repo, "commit", "-m", "Add unrelated file");
            const item = yield* startItem(world);
            NodeFS.writeFileSync(NodePath.join(item.worktreePath!, "app.txt"), "approved");
            const review = yield* handInAndOpenReview(world, item.itemId);
            yield* gradeAndSettle(world, review, passingGrades);
            NodeFS.writeFileSync(NodePath.join(repo, "app.txt"), "pending");
            if (staged) gitOutput(repo, "add", "app.txt");
            NodeFS.writeFileSync(NodePath.join(repo, "other.txt"), "unrelated");
            NodeFS.writeFileSync(NodePath.join(repo, "scratch.txt"), "private");
            yield* (yield* VibeScheduler).drain;
            const landed = yield* getItem(item.itemId);
            assert.strictEqual(landed.status, "done", landed.attention?.message);
            assert.strictEqual(gitOutput(repo, "show", "HEAD:app.txt"), "approved");
            assert.strictEqual(gitOutput(repo, "show", "refs/stash:app.txt"), "pending");
            assert.strictEqual(gitOutput(repo, "stash", "show", "--name-only"), "app.txt");
            assert.strictEqual(
              NodeFS.readFileSync(NodePath.join(repo, "other.txt"), "utf8"),
              "unrelated",
            );
            assert.strictEqual(
              NodeFS.readFileSync(NodePath.join(repo, "scratch.txt"), "utf8"),
              "private",
            );
            const sha = gitOutput(repo, "rev-parse", "refs/stash");
            assert.isTrue(
              (yield* boards.snapshot(projectId)).notes.some((n) => n.text.includes(sha)),
            );
          }),
        ),
    );
  }

  it.effect(
    "stashes overlapping target local changes on retryItem({ stashTargetChanges: true }) and allows moving a merge-blocked item to the end of the queue",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-merge-stash-retry-"));
      const repo = NodePath.join(scratch, "repo");
      makeRepository(repo);
      world.workspaceRoot = repo;

      return Effect.gen(function* () {
        const boards = yield* setUp;
        yield* boards.updateBoard({
          projectId,
          releaseApproval: "manual",
          autoReleaseReview: false,
        });
        const scheduler = yield* VibeScheduler;

        const first = yield* startItem(world, "Overlap merge stash item");
        NodeFS.writeFileSync(NodePath.join(first.worktreePath!, "app.txt"), "from-first\n");
        const firstReview = yield* handInAndOpenReview(world, first.itemId);
        yield* gradeAndSettle(world, firstReview, passingGrades);

        // Unrelated staged work requires the explicit stash path.
        NodeFS.writeFileSync(NodePath.join(repo, "app.txt"), "uncommitted local edit\n");
        NodeFS.writeFileSync(NodePath.join(repo, "local-notes.txt"), "keep me\n");
        gitOutput(repo, "add", "local-notes.txt");

        yield* boards.shipRelease({ projectId });
        yield* scheduler.drain;

        const blocked = yield* getItem(first.itemId);
        assert.strictEqual(blocked.status, "needs-you");
        assert.strictEqual(blocked.attention?.kind, "merge-blocked");
        assert.include(blocked.attention?.message ?? "", "uncommitted local changes");

        // Rejects stashTargetChanges when moving to end of queue.
        const rejectedEndStash = yield* boards
          .retryItem(first.itemId, "end", { stashTargetChanges: true })
          .pipe(Effect.flip);
        assert.strictEqual(rejectedEndStash._tag, "VibeInvalidRequestError");

        // Stashing and retrying saves local edits to git stash, logs recovery note, and lands cleanly.
        const retried = yield* boards.retryItem(first.itemId, "front", {
          stashTargetChanges: true,
        });
        assert.strictEqual(retried.status, "merging");
        yield* scheduler.drain;

        const landed = yield* getItem(first.itemId);
        assert.strictEqual(landed.status, "done");
        assert.strictEqual(landed.attention, null);
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(repo, "app.txt"), "utf8"),
          "from-first\n",
        );
        const stashList = runGit(repo, ["stash", "list"]).stdout;
        assert.include(stashList, "Overlap merge stash item");

        const snap = yield* boards.snapshot(projectId);
        const stashNote = snap.notes.find(
          (note) => note.itemId === first.itemId && note.text.includes("git stash pop"),
        );
        assert.ok(stashNote);

        // Second item also hits merge-blocked. Move to end of queue sends it back to finish
        // its merge: it keeps its approval and its release waits as Changes requested.
        const second = yield* startItem(world, "Overlap merge requeue item");
        NodeFS.writeFileSync(NodePath.join(second.worktreePath!, "app.txt"), "from-second\n");
        const secondReview = yield* handInAndOpenReview(world, second.itemId);
        yield* gradeAndSettle(world, secondReview, passingGrades);
        NodeFS.writeFileSync(NodePath.join(repo, "app.txt"), "dirty again\n");
        NodeFS.writeFileSync(NodePath.join(repo, "other.txt"), "stage separately");
        gitOutput(repo, "add", "other.txt");

        const release = yield* boards.shipRelease({ projectId });
        yield* scheduler.drain;

        const blockedSecond = yield* getItem(second.itemId);
        assert.strictEqual(blockedSecond.status, "needs-you");
        assert.strictEqual(blockedSecond.attention?.kind, "merge-blocked");

        const requeued = yield* boards.retryItem(second.itemId, "end");
        assert.strictEqual(requeued.status, "queued");
        assert.strictEqual(requeued.attention, null);
        assert.strictEqual(requeued.releaseDecision, null);

        assert.strictEqual(requeued.mergeResolution?.source, "merge-failed");
        assert.include(requeued.mergeResolution?.detail ?? "", "uncommitted local changes");

        const store = yield* VibeStore;
        const storedRequeued = Option.getOrUndefined(yield* store.getItem(second.itemId));
        assert.strictEqual(storedRequeued?.releaseApprovedAt, blockedSecond.releaseApprovedAt);
        assert.strictEqual(storedRequeued?.releaseThreadId, null);
        const parkedRelease = Option.getOrUndefined(yield* store.getRelease(release.releaseId));
        assert.strictEqual(parkedRelease?.status, "changes-requested");
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "passes latest shipped release version to Release Agent, auto-increments repeated/stale versions, preserves explicit overrides, and forwards distinct versions to Deploy Agent",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-release-ver-"));
      const repo = NodePath.join(scratch, "repo");
      makeRepository(repo);
      world.workspaceRoot = repo;

      const stagePassedItem = (title: string, fileName: string, content: string) =>
        Effect.gen(function* () {
          const item = yield* startItem(world, title);
          NodeFS.writeFileSync(NodePath.join(item.worktreePath!, fileName), content);
          const review = yield* handInAndOpenReview(world, item.itemId);
          yield* gradeAndSettle(world, review, passingGrades);
          return item;
        });

      const finishDeployForRelease = (releaseId: VibeReleaseId, expectedVersion: string) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          yield* scheduler.drain;
          const deploying = Option.getOrThrow(yield* store.getRelease(releaseId));
          assert.strictEqual(deploying.releaseVersion, expectedVersion);
          assert.strictEqual(deploying.deployStatus, "running");
          assert.ok(deploying.deployThreadId);
          const deployCreate = world.commands.find(
            (cmd): cmd is Extract<OrchestrationCommand, { type: "thread.create" }> =>
              cmd.type === "thread.create" && cmd.threadId === deploying.deployThreadId,
          );
          assert.ok(deployCreate);
          assert.strictEqual(deployCreate.title, VIBE_DEPLOY_THREAD_TITLE);
          const deployPrompt = world.commands.findLast(
            (cmd): cmd is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
              cmd.type === "thread.turn.start" && cmd.threadId === deploying.deployThreadId,
          );
          assert.ok(deployPrompt);
          assert.include(deployPrompt.message.text, `- Version: "${expectedVersion}"`);
          yield* boards.submitDeployResult({
            threadId: deploying.deployThreadId,
            status: "succeeded",
            summary: `Deployed ${expectedVersion}.`,
          });
          yield* scheduler.drain;
        });

      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;

        yield* boards.updateBoard({
          projectId,
          releaseApproval: "manual",
          autoReleaseReview: true,
          deployMode: "auto",
          deployPrompt: "Deploy release.",
          deployModelSelection: model,
        });

        // Release 1: no prior shipped release versions yet -> accepts v0.1.1013.
        const item1 = yield* stagePassedItem("Release item 1", "r1.txt", "one\n");
        const ship1 = yield* boards.shipRelease({ projectId, itemIds: [item1.itemId] });
        yield* scheduler.drain;
        const audit1 = yield* getItem(item1.itemId);
        assert.ok(audit1.releaseThreadId);
        const prompt1 = lastTurnStart(world);
        assert.strictEqual(prompt1.threadId, audit1.releaseThreadId);
        assert.notInclude(prompt1.message.text, "latest merged Vibe version");
        yield* boards.submitReleaseDecision({
          threadId: audit1.releaseThreadId,
          verdict: "approve",
          summary: "Release 1 clean.",
          releaseVersion: "v0.1.1013",
        });
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(item1.itemId)).releaseVersion, "v0.1.1013");
        yield* finishDeployForRelease(ship1.releaseId, "v0.1.1013");

        // Release 2: prompt surfaces v0.1.1013 + suggested v0.1.1014; even if Release Agent repeats v0.1.1013, server bumps to v0.1.1014.
        const item2 = yield* stagePassedItem("Release item 2", "r2.txt", "two\n");
        const ship2 = yield* boards.shipRelease({ projectId, itemIds: [item2.itemId] });
        yield* scheduler.drain;
        const audit2 = yield* getItem(item2.itemId);
        assert.ok(audit2.releaseThreadId);
        const prompt2 = lastTurnStart(world);
        assert.strictEqual(prompt2.threadId, audit2.releaseThreadId);
        assert.include(
          prompt2.message.text,
          'the latest merged Vibe version on `main` was "v0.1.1013"',
        );
        assert.include(prompt2.message.text, '(for example, "v0.1.1014"');
        yield* boards.submitReleaseDecision({
          threadId: audit2.releaseThreadId,
          verdict: "approve",
          summary: "Release 2 clean.",
          releaseVersion: "v0.1.1013",
        });
        yield* scheduler.drain;
        const landed2 = yield* getItem(item2.itemId);
        assert.strictEqual(landed2.releaseVersion, "v0.1.1014");
        const snapAfter2 = yield* boards.snapshot(projectId);
        assert.ok(
          snapAfter2.notes.some(
            (n) =>
              n.itemId === item2.itemId &&
              n.text.includes("v0.1.1014; auto-incremented past v0.1.1013"),
          ),
        );
        yield* finishDeployForRelease(ship2.releaseId, "v0.1.1014");

        // Release 3: Release Agent omits releaseVersion -> server still advances monotonically to v0.1.1015.
        const item3 = yield* stagePassedItem("Release item 3", "r3.txt", "three\n");
        const ship3 = yield* boards.shipRelease({ projectId, itemIds: [item3.itemId] });
        yield* scheduler.drain;
        const audit3 = yield* getItem(item3.itemId);
        assert.ok(audit3.releaseThreadId);
        const prompt3 = lastTurnStart(world);
        assert.include(
          prompt3.message.text,
          'the latest merged Vibe version on `main` was "v0.1.1014"',
        );
        assert.include(prompt3.message.text, '(for example, "v0.1.1015"');
        yield* boards.submitReleaseDecision({
          threadId: audit3.releaseThreadId,
          verdict: "approve",
          summary: "Release 3 clean.",
        });
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(item3.itemId)).releaseVersion, "v0.1.1015");
        yield* finishDeployForRelease(ship3.releaseId, "v0.1.1015");

        // Release 4: explicit user override via shipRelease is preserved verbatim even if lower.
        const item4 = yield* stagePassedItem("Release item 4", "r4.txt", "four\n");
        const ship4 = yield* boards.shipRelease({
          projectId,
          itemIds: [item4.itemId],
          releaseVersion: "v0.1.1014",
        });
        yield* scheduler.drain;
        const audit4 = yield* getItem(item4.itemId);
        assert.ok(audit4.releaseThreadId);
        const prompt4 = lastTurnStart(world);
        assert.include(prompt4.message.text, 'the user requested version "v0.1.1014"');
        yield* boards.submitReleaseDecision({
          threadId: audit4.releaseThreadId,
          verdict: "approve",
          summary: "Release 4 explicit override.",
          releaseVersion: "v0.1.1014",
        });
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(item4.itemId)).releaseVersion, "v0.1.1014");
        yield* finishDeployForRelease(ship4.releaseId, "v0.1.1014");

        // Release 5: auto-inferred release after an explicit lower override still advances past the highest prior semver (v0.1.1015 -> v0.1.1016).
        const item5 = yield* stagePassedItem("Release item 5", "r5.txt", "five\n");
        const ship5 = yield* boards.shipRelease({ projectId, itemIds: [item5.itemId] });
        yield* scheduler.drain;
        const audit5 = yield* getItem(item5.itemId);
        assert.ok(audit5.releaseThreadId);
        const prompt5 = lastTurnStart(world);
        assert.include(
          prompt5.message.text,
          'the latest merged Vibe version on `main` was "v0.1.1015"',
        );
        yield* boards.submitReleaseDecision({
          threadId: audit5.releaseThreadId,
          verdict: "approve",
          summary: "Release 5 clean.",
          releaseVersion: "v0.1.1013",
        });
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(item5.itemId)).releaseVersion, "v0.1.1016");
        yield* finishDeployForRelease(ship5.releaseId, "v0.1.1016");

        // Verify Release Preview & Release History expose the distinct versions in reverse chronological order.
        const preview = yield* boards.releasePreview(projectId);
        const history = yield* boards.releaseHistory({ projectId });
        const expectedOrder = ["v0.1.1016", "v0.1.1014", "v0.1.1015", "v0.1.1014", "v0.1.1013"];
        assert.deepStrictEqual(
          preview.recentReleases.slice(0, 5).map((entry) => entry.releaseVersion),
          expectedOrder,
        );
        assert.deepStrictEqual(
          history.releases.slice(0, 5).map((entry) => entry.releaseVersion),
          expectedOrder,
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
    "isolates release versions per branch, keeps multi-item batch releases on one version, and prevents concurrent releases from colliding at approval or landing",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-release-scope-"));
      const repo = NodePath.join(scratch, "repo");
      makeRepository(repo);
      runGit(repo, ["branch", "dev"]);
      world.workspaceRoot = repo;

      const stagePassedItem = (title: string, fileName: string, content: string) =>
        Effect.gen(function* () {
          const item = yield* startItem(world, title);
          NodeFS.writeFileSync(NodePath.join(item.worktreePath!, fileName), content);
          const review = yield* handInAndOpenReview(world, item.itemId);
          yield* gradeAndSettle(world, review, passingGrades);
          return item;
        });

      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;

        yield* boards.updateBoard({
          projectId,
          releaseApproval: "manual",
          autoReleaseReview: true,
          reuseChats: false,
        });

        // 1. Ship v1.0.0 on main.
        const mainSeed = yield* stagePassedItem("Main baseline", "base.txt", "main\n");
        yield* boards.shipRelease({ projectId, itemIds: [mainSeed.itemId] });
        yield* scheduler.drain;
        const mainSeedAudit = yield* getItem(mainSeed.itemId);
        yield* boards.submitReleaseDecision({
          threadId: mainSeedAudit.releaseThreadId!,
          verdict: "approve",
          summary: "Main baseline.",
          releaseVersion: "v1.0.0",
        });
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(mainSeed.itemId)).releaseVersion, "v1.0.0");

        // 2. Branch isolation: shipping on `dev` does not inherit `main`'s v1.0.0.
        yield* boards.updateBoard({ projectId, targetBranch: "dev" });
        const devItem = yield* stagePassedItem("Dev item", "dev.txt", "dev\n");
        const devShip = yield* boards.shipRelease({
          projectId,
          itemIds: [devItem.itemId],
          targetBranch: "dev",
        });
        yield* scheduler.drain;
        const devAudit = yield* getItem(devItem.itemId);
        const devPrompt = world.commands.findLast(
          (cmd): cmd is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
            cmd.type === "thread.turn.start" && cmd.threadId === devAudit.releaseThreadId,
        );
        assert.ok(devPrompt);
        assert.notInclude(devPrompt.message.text, "v1.0.0");
        yield* boards.submitReleaseDecision({
          threadId: devAudit.releaseThreadId!,
          verdict: "approve",
          summary: "Dev release.",
          releaseVersion: "v0.5.0",
        });
        yield* scheduler.drain;
        assert.strictEqual(
          Option.getOrThrow(yield* store.getRelease(devShip.releaseId)).releaseVersion,
          "v0.5.0",
        );

        // 3. Multi-item batch on main stays on a single incremented version (v1.0.1).
        yield* boards.updateBoard({ projectId, targetBranch: "main" });
        const batchA = yield* stagePassedItem("Batch A", "batch-a.txt", "a\n");
        const batchB = yield* stagePassedItem("Batch B", "batch-b.txt", "b\n");
        const batchShip = yield* boards.shipRelease({
          projectId,
          itemIds: [batchA.itemId, batchB.itemId],
        });
        yield* scheduler.drain;

        const batchAAudit = yield* getItem(batchA.itemId);
        const batchBAudit = yield* getItem(batchB.itemId);
        assert.ok(batchAAudit.releaseThreadId);
        assert.ok(batchBAudit.releaseThreadId);

        // Approve & land batchA first (repeats v1.0.0 -> auto-incremented to v1.0.1).
        yield* boards.submitReleaseDecision({
          threadId: batchAAudit.releaseThreadId,
          verdict: "approve",
          summary: "Batch A ok.",
          releaseVersion: "v1.0.0",
        });
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(batchA.itemId)).releaseVersion, "v1.0.1");
        assert.strictEqual(
          Option.getOrThrow(yield* store.getRelease(batchShip.releaseId)).releaseVersion,
          "v1.0.1",
        );

        // Now approve & land batchB -> belongs to the same batch release, keeps v1.0.1.
        yield* boards.submitReleaseDecision({
          threadId: batchBAudit.releaseThreadId,
          verdict: "approve",
          summary: "Batch B ok.",
          releaseVersion: "v1.0.1",
        });
        yield* scheduler.drain;
        assert.strictEqual(
          Option.getOrThrow(yield* store.getRelease(batchShip.releaseId)).status,
          "shipped",
        );
        assert.strictEqual(
          Option.getOrThrow(yield* store.getRelease(batchShip.releaseId)).releaseVersion,
          "v1.0.1",
        );
        assert.strictEqual((yield* getItem(batchB.itemId)).releaseVersion, "v1.0.1");

        // 4. Concurrent separate releases: approval-time deduplication + landing-time atomic safeguard.
        const concA = yield* stagePassedItem("Concurrent A", "conc-a.txt", "ca\n");
        const concB = yield* stagePassedItem("Concurrent B", "conc-b.txt", "cb\n");
        const shipA = yield* boards.shipRelease({ projectId, itemIds: [concA.itemId] });
        const shipB = yield* boards.shipRelease({ projectId, itemIds: [concB.itemId] });
        yield* scheduler.drain;

        const auditA = yield* getItem(concA.itemId);
        const auditB = yield* getItem(concB.itemId);
        assert.ok(auditA.releaseThreadId);
        assert.ok(auditB.releaseThreadId);

        // Approve both before either lands; concB must see concA's claimed v1.0.2 and advance to v1.0.3.
        yield* boards.submitReleaseDecision({
          threadId: auditA.releaseThreadId,
          verdict: "approve",
          summary: "Conc A ok.",
          releaseVersion: "v1.0.1",
        });
        yield* boards.submitReleaseDecision({
          threadId: auditB.releaseThreadId,
          verdict: "approve",
          summary: "Conc B ok.",
          releaseVersion: "v1.0.1",
        });
        assert.strictEqual((yield* getItem(concA.itemId)).releaseVersion, "v1.0.2");
        assert.strictEqual((yield* getItem(concB.itemId)).releaseVersion, "v1.0.3");

        // Also simulate a pre-existing stale duplicate on concB right before landing to prove recordReleaseMember enforces uniqueness atomically.
        const concBBeforeLand = yield* getItem(concB.itemId);
        yield* store.saveItem({ ...concBBeforeLand, releaseVersion: "v1.0.2" as never });

        yield* scheduler.drain;
        const releaseA = Option.getOrThrow(yield* store.getRelease(shipA.releaseId));
        const releaseB = Option.getOrThrow(yield* store.getRelease(shipB.releaseId));
        assert.strictEqual(releaseA.status, "shipped");
        assert.strictEqual(releaseB.status, "shipped");
        const landedVersions = [releaseA.releaseVersion, releaseB.releaseVersion].toSorted();
        assert.deepStrictEqual(landedVersions, ["v1.0.2", "v1.0.3"]);
        assert.strictEqual((yield* getItem(concA.itemId)).releaseVersion, releaseA.releaseVersion);
        assert.strictEqual((yield* getItem(concB.itemId)).releaseVersion, releaseB.releaseVersion);
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "writes Merge summary notes when settling Merge Agent chats and deduplicates legacy Release summary notes",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        const sql = yield* SqlClient.SqlClient;
        const now = DateTime.formatIso(yield* DateTime.now);
        const summaryText = "Verified candidate merge commit and landed cleanly.";

        const seedDoneMergeChat = (title: string, seedLegacyNote: boolean) =>
          Effect.gen(function* () {
            const created = yield* boards.createItem({
              projectId,
              title,
              description: "Check settled Merge Agent summary note.",
            });
            const releaseThreadId = ThreadId.make(
              `${VIBE_RELEASE_THREAD_ID_PREFIX}${created.itemId}`,
            );
            const latest = yield* getItem(created.itemId);
            yield* store.saveItem({
              ...latest,
              status: "done",
              releaseThreadId,
              releaseSummary: null,
              completedAt: now,
              updatedAt: now,
            });
            yield* sql`INSERT INTO projection_threads
              (thread_id, project_id, title, created_at, updated_at)
              VALUES (${releaseThreadId}, ${projectId}, ${`Merge: ${title}`}, ${now}, ${now})`;
            yield* sql`INSERT INTO projection_thread_messages
              (message_id, thread_id, role, text, is_streaming, created_at, updated_at)
              VALUES (${`msg-${created.itemId}`}, ${releaseThreadId}, 'assistant', ${`${summaryText}\n\nAGENT_STOP`}, 0, ${now}, ${now})`;
            world.shells.set(releaseThreadId, {
              id: releaseThreadId,
              projectId,
              isSideChat: false,
              archivedAt: null,
              session: null,
              hasPendingApprovals: false,
              hasPendingUserInput: false,
              settledOverride: null,
              settledAt: null,
            } as never);
            if (seedLegacyNote) {
              yield* store.insertNote({
                noteId: VibeNoteId.make(`legacy-note-${created.itemId}`),
                itemId: created.itemId,
                kind: "system",
                text: `Release summary: ${summaryText}`,
                createdAt: now,
              });
            }
            return created.itemId;
          });

        const freshItemId = yield* seedDoneMergeChat("Fresh merge summary", false);
        const legacyItemId = yield* seedDoneMergeChat("Legacy release summary", true);

        yield* scheduler.drain;

        const freshDetail = yield* boards.itemDetail(freshItemId);
        const freshSummaryNotes = freshDetail.notes
          .map((n) => n.text)
          .filter(
            (text) => text.startsWith("Merge summary: ") || text.startsWith("Release summary: "),
          );
        assert.deepStrictEqual(freshSummaryNotes, [`Merge summary: ${summaryText}`]);
        assert.strictEqual(freshDetail.item.releaseSummary, summaryText);

        const legacyDetail = yield* boards.itemDetail(legacyItemId);
        const legacySummaryNotes = legacyDetail.notes
          .map((n) => n.text)
          .filter(
            (text) => text.startsWith("Merge summary: ") || text.startsWith("Release summary: "),
          );
        assert.deepStrictEqual(legacySummaryNotes, [`Release summary: ${summaryText}`]);
        assert.strictEqual(legacyDetail.item.releaseSummary, summaryText);
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );
});
