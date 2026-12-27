// @effect-diagnostics nodeBuiltinImport:off - Worktree tests create throwaway git repositories in temp directories.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  VIBE_RELEASE_THREAD_ID_PREFIX,
  VIBE_REVIEW_THREAD_ID_PREFIX,
  type VibeItemId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { VibeStore } from "../persistence/Services/VibeStore.ts";
import { VibeBoards } from "./VibeBoards.ts";
import { VibeScheduler } from "./VibeScheduler.ts";
import {
  type World,
  drainSettled,
  fakeTypecheck,
  getItem,
  gitOutput,
  gradeAndSettle,
  handInAndOpenReview,
  makeLayer,
  makeRepository,
  newWorld,
  passingGrades,
  projectId,
  runGit,
  setUp,
  settleTurn,
  submitInspected,
  turnStarts,
} from "./VibeScheduler.test-fixture.ts";

const withRealRepo = <A, E>(
  test: (
    world: World,
  ) => Effect.Effect<A, E, VibeBoards | VibeScheduler | VibeStore | SqlClient.SqlClient>,
  options: { readonly typecheck?: ReturnType<typeof fakeTypecheck> } = {},
) => {
  const scratch = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-skip-review-")),
  );
  const repo = NodePath.join(scratch, "repo");
  const worktreesDir = NodePath.join(scratch, "worktrees");
  makeRepository(repo);
  const world = newWorld();
  world.workspaceRoot = repo;
  return Effect.gen(function* () {
    yield* setUp;
    return yield* test(world);
  }).pipe(
    Effect.provide(
      makeLayer(world, {
        realGit: true,
        worktreesDir,
        ...(options.typecheck ? { typecheck: options.typecheck } : {}),
      }),
    ),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true }))),
  );
};

const listItemNotes = (itemId: VibeItemId) =>
  Effect.gen(function* () {
    const store = yield* VibeStore;
    return yield* store.listItemNotes(itemId, 100);
  });

const startCustomItem = (
  _world: World,
  input: {
    readonly title: string;
    readonly description?: string;
    readonly skipReview?: boolean;
    readonly fastMode?: boolean | null;
  },
) =>
  Effect.gen(function* () {
    const boards = yield* VibeBoards;
    const scheduler = yield* VibeScheduler;
    const created = yield* boards.createItem({
      projectId,
      title: input.title,
      description: input.description ?? "[inspection] Verify the change.",
      ...(input.skipReview !== undefined ? { skipReview: input.skipReview } : {}),
      ...(input.fastMode !== undefined ? { fastMode: input.fastMode } : {}),
    });
    yield* scheduler.drain; // claim + chat
    yield* scheduler.drain; // first prompt
    const item = yield* getItem(created.itemId);
    assert.ok(item.workerThreadId && item.promptMessageId);
    return item;
  });

describe("VibeScheduler per-ticket skipReview", () => {
  it.effect(
    "toggles skipReview with activity notes and refuses edits on merging or done items",
    () =>
      withRealRepo((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const created = yield* boards.createItem({
            projectId,
            title: "Toggle skip review",
            description: "Test toggling.",
          });
          assert.notProperty(created, "skipReview");

          const enabled = yield* boards.updateItem({ itemId: created.itemId, skipReview: true });
          assert.isTrue(enabled.skipReview);
          const disabled = yield* boards.updateItem({ itemId: created.itemId, skipReview: false });
          assert.notProperty(disabled, "skipReview");

          const notes = (yield* listItemNotes(created.itemId)).map((note) => note.text);
          assert.isTrue(notes.some((text) => text.includes("Skip review → on:")));
          assert.isTrue(notes.some((text) => text.includes("Skip review → off:")));

          // Re-enable, move straight to Staged, ship into merging, then verify refusal on merging & done.
          yield* boards.updateItem({ itemId: created.itemId, skipReview: true });
          const scheduler = yield* VibeScheduler;
          yield* boards.updateBoard({
            projectId,
            autoReleaseReview: false,
            releaseApproval: "manual",
          });
          yield* scheduler.drain;
          yield* scheduler.drain;
          const working = yield* getItem(created.itemId);
          assert.ok(working.worktreePath && working.workerThreadId && working.promptMessageId);
          NodeFS.writeFileSync(NodePath.join(working.worktreePath, "toggle.txt"), "hello\n");
          yield* submitInspected({ threadId: working.workerThreadId, summary: "Done." });
          yield* settleTurn(world, {
            threadId: working.workerThreadId,
            messageId: working.promptMessageId,
            state: "completed",
          });
          yield* drainSettled;
          assert.strictEqual((yield* getItem(created.itemId)).status, "ready-to-release");

          yield* boards.shipRelease({ projectId, itemIds: [created.itemId] });
          assert.strictEqual((yield* getItem(created.itemId)).status, "merging");
          const mergingErr = yield* boards
            .updateItem({ itemId: created.itemId, skipReview: false })
            .pipe(Effect.flip);
          assert.include(mergingErr.message, "merging or done");

          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(created.itemId)).status, "done");
          const doneErr = yield* boards
            .updateItem({ itemId: created.itemId, skipReview: false })
            .pipe(Effect.flip);
          assert.include(doneErr.message, "merging or done");
        }),
      ),
  );

  it.effect(
    "moves worktree hand-ins straight to ready-to-release without auto-merging on auto and manual boards, settles chats, releases leases and slots, and commits leftovers",
    () =>
      withRealRepo((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          // Auto-merge is ON, with maxConcurrentAgents=1 and a host resource to verify release of both.
          yield* boards.updateBoard({
            projectId,
            maxConcurrentAgents: 1,
            releaseApproval: "auto",
            autoReleaseReview: false,
            hostResources: [{ name: "GPU", mode: "count", capacity: 1 }],
          });

          const first = yield* startCustomItem(world, {
            title: "Skip via submitWork on auto board",
            skipReview: true,
          });
          const second = yield* boards.createItem({
            projectId,
            title: "Skip via AGENT_STOP on manual board",
            description: "[inspection] Second ticket.",
            skipReview: true,
          });
          // Acquire a host resource lease and place a mergeAfter hold on the first ticket.
          const lease = yield* boards.requestResourceLease({
            threadId: first.workerThreadId!,
            resource: "GPU",
          });
          assert.strictEqual(lease.status, "granted");
          yield* boards.setMergeAfter(
            { itemId: first.itemId, condition: { kind: "release" }, reason: "Wait for launch" },
            { kind: "owner" },
          );

          // Leave an uncommitted file in the worktree to confirm clean leftovers get committed.
          NodeFS.writeFileSync(NodePath.join(first.worktreePath!, "leftover.txt"), "committed\n");
          yield* submitInspected({ threadId: first.workerThreadId!, summary: "Built cleanly." });
          yield* settleTurn(world, {
            threadId: first.workerThreadId!,
            messageId: first.promptMessageId!,
            state: "completed",
          });
          yield* drainSettled;

          const stagedFirst = yield* getItem(first.itemId);
          assert.strictEqual(stagedFirst.status, "ready-to-release");
          assert.isNull(stagedFirst.releaseApprovedAt, "must never auto-approve on auto board");
          assert.ok(stagedFirst.mergeAfter, "preserves mergeAfter hold");
          assert.lengthOf(
            yield* store.listItemReviews(first.itemId),
            0,
            "no Reviewer round created",
          );
          assert.lengthOf(
            yield* store.listItemResourceLeases(first.itemId),
            0,
            "host resource leases released",
          );
          assert.isTrue(
            world.commands.some(
              (cmd) => cmd.type === "thread.settle" && cmd.threadId === first.workerThreadId,
            ),
            "Builder chat settled",
          );
          assert.strictEqual(
            gitOutput(first.worktreePath!, "status", "--porcelain").trim(),
            "",
            "leftover worktree file was committed",
          );
          const firstNotes = (yield* listItemNotes(first.itemId)).map((note) => note.text);
          assert.isTrue(
            firstNotes.some((text) => text.includes("Review skipped — moved straight to Staged")),
          );

          // Lifting the hold on an auto board without Merge anyway must still keep skipReview in Staged.
          yield* boards.liftMergeAfter(first.itemId, { kind: "owner" });
          yield* scheduler.drain;
          const afterLift = yield* getItem(first.itemId);
          assert.strictEqual(afterLift.status, "ready-to-release");
          assert.isNull(afterLift.releaseApprovedAt);

          // Concurrency slot freed: second queued ticket picked up immediately.
          yield* scheduler.drain;
          yield* scheduler.drain;
          const workingSecond = yield* getItem(second.itemId);
          assert.strictEqual(workingSecond.status, "working");
          assert.ok(workingSecond.workerThreadId && workingSecond.promptMessageId);

          // Switch board to manual and complete second via clean AGENT_STOP fallback without submitWork.
          yield* boards.updateBoard({ projectId, releaseApproval: "manual" });
          NodeFS.writeFileSync(NodePath.join(workingSecond.worktreePath!, "fallback.txt"), "ok\n");
          yield* settleTurn(world, {
            threadId: workingSecond.workerThreadId,
            messageId: workingSecond.promptMessageId,
            state: "completed",
            reply: "Finished all edits.\nAGENT_STOP",
          });
          yield* drainSettled;

          const stagedSecond = yield* getItem(second.itemId);
          assert.strictEqual(stagedSecond.status, "ready-to-release");
          assert.isNull(stagedSecond.releaseApprovedAt);
          assert.lengthOf(yield* store.listItemReviews(second.itemId), 0);
          assert.strictEqual(
            gitOutput(workingSecond.worktreePath!, "status", "--porcelain").trim(),
            "",
          );

          // Switching releaseApproval back to auto must NOT auto-merge or fail on staged skipReview items.
          yield* boards.updateBoard({ projectId, releaseApproval: "auto" });
          assert.strictEqual((yield* getItem(first.itemId)).status, "ready-to-release");
          assert.strictEqual((yield* getItem(second.itemId)).status, "ready-to-release");

          // Release preview marks both staged items with skipReview: true and no grades.
          const preview = yield* boards.releasePreview(projectId);
          assert.strictEqual(preview.stagedItems.length, 2);
          for (const entry of preview.stagedItems) {
            assert.isTrue(entry.skipReview);
            assert.isNull(entry.lowestGrade);
            assert.isNull(entry.reviewSummary);
          }
        }),
      ),
  );

  it.effect("transitions folder-mode skipReview tickets straight to done and settles chats", () => {
    const world = newWorld();
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const scheduler = yield* VibeScheduler;
      const store = yield* VibeStore;

      const created = yield* boards.createItem({
        projectId,
        title: "Folder mode skip review",
        description: "[inspection] Edit folder file.",
        skipReview: true,
      });
      yield* scheduler.drain;
      yield* scheduler.drain;
      const working = yield* getItem(created.itemId);
      assert.strictEqual(working.workspaceKind, "folder");
      assert.ok(working.workerThreadId && working.promptMessageId);

      yield* settleTurn(world, {
        threadId: working.workerThreadId,
        messageId: working.promptMessageId,
        state: "completed",
        reply: "Updated folder files.\nAGENT_STOP",
      });
      yield* drainSettled;

      const done = yield* getItem(created.itemId);
      assert.strictEqual(done.status, "done");
      assert.ok(done.completedAt);
      assert.lengthOf(yield* store.listItemReviews(created.itemId), 0);
      assert.isTrue(
        world.commands.some(
          (cmd) => cmd.type === "thread.settle" && cmd.threadId === working.workerThreadId,
        ),
      );
      const notes = (yield* listItemNotes(created.itemId)).map((note) => note.text);
      assert.isTrue(
        notes.some((text) => text.includes("Review skipped — moved straight to Staged")),
      );
    }).pipe(Effect.provide(makeLayer(world, { realGit: false })));
  });

  it.effect(
    "enforces hand-in hygiene on skipReview (open question wait, untracked archives, unrequested docs screenshots, and fastMode-governed typecheck)",
    () => {
      const typecheck = fakeTypecheck({
        status: "new-errors",
        packages: ["apps/server"],
        existing: 0,
        receiptId: "tc-1",
        errors: [
          {
            file: "apps/server/src/example.ts",
            line: 10,
            column: 2,
            code: "TS2322",
            severity: "error" as const,
            message: "Type 'string' is not assignable to type 'number'.",
          },
        ],
      });
      return withRealRepo(
        (world) =>
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;
            yield* boards.updateBoard({ projectId, maxConcurrentAgents: 4 });

            // 1. Standard skipReview ticket hits hand-in typecheck errors -> returns to Builder;
            // once fastMode is true, typecheck is skipped and it stages.
            const tcItem = yield* startCustomItem(world, {
              title: "Typecheck orthogonal to skipReview",
              skipReview: true,
              fastMode: false,
            });
            NodeFS.writeFileSync(
              NodePath.join(tcItem.worktreePath!, "code.ts"),
              "export const x = 1;\n",
            );
            yield* settleTurn(world, {
              threadId: tcItem.workerThreadId!,
              messageId: tcItem.promptMessageId!,
              state: "completed",
              reply: "Done.\nAGENT_STOP",
            });
            yield* drainSettled;
            assert.isAbove(typecheck.asked.length, 0, "standard skipReview ran hand-in typecheck");
            const returned = yield* getItem(tcItem.itemId);
            assert.strictEqual(
              returned.status,
              "working",
              "returned to Builder on new typecheck errors",
            );

            // Enabling fastMode skips the hand-in typecheck and stages cleanly.
            const callsBeforeFast = typecheck.asked.length;
            yield* boards.updateItem({ itemId: tcItem.itemId, fastMode: true });
            yield* scheduler.drain; // dispatches repair prompt
            const workingAgain = yield* getItem(tcItem.itemId);
            assert.ok(workingAgain.promptMessageId);
            yield* settleTurn(world, {
              threadId: workingAgain.workerThreadId!,
              messageId: workingAgain.promptMessageId,
              state: "completed",
              reply: "Ready.\nAGENT_STOP",
            });
            yield* drainSettled;
            assert.strictEqual(
              typecheck.asked.length,
              callsBeforeFast,
              "fastMode skipped typecheck",
            );
            assert.strictEqual((yield* getItem(tcItem.itemId)).status, "ready-to-release");

            // 2. Untracked archive outside .solla-cache/ pauses in Needs you on AGENT_STOP hand-in.
            const archiveItem = yield* startCustomItem(world, {
              title: "Archive hygiene check",
              skipReview: true,
              fastMode: true,
            });
            NodeFS.writeFileSync(NodePath.join(archiveItem.worktreePath!, "bundle.zip"), "zipdata");
            yield* settleTurn(world, {
              threadId: archiveItem.workerThreadId!,
              messageId: archiveItem.promptMessageId!,
              state: "completed",
              reply: "Done.\nAGENT_STOP",
            });
            yield* drainSettled;
            const archivePaused = yield* getItem(archiveItem.itemId);
            assert.strictEqual(archivePaused.status, "needs-you");
            assert.include(archivePaused.attention?.message ?? "", "bundle.zip");

            // 3. Unrequested repo docs screenshot pauses in Needs you on AGENT_STOP hand-in.
            const docsItem = yield* startCustomItem(world, {
              title: "Docs screenshot hygiene check",
              skipReview: true,
              fastMode: true,
            });
            const shotDir = NodePath.join(docsItem.worktreePath!, "docs/verify");
            NodeFS.mkdirSync(shotDir, { recursive: true });
            NodeFS.writeFileSync(NodePath.join(shotDir, "capture.png"), "png");
            yield* settleTurn(world, {
              threadId: docsItem.workerThreadId!,
              messageId: docsItem.promptMessageId!,
              state: "completed",
              reply: "Done.\nAGENT_STOP",
            });
            yield* drainSettled;
            const docsPaused = yield* getItem(docsItem.itemId);
            assert.strictEqual(docsPaused.status, "needs-you");
            assert.include(docsPaused.attention?.message ?? "", "docs/verify/capture.png");

            // 4. Open unanswered Builder question card holds staging until resolved.
            const questionItem = yield* startCustomItem(world, {
              title: "Open question holds skipReview staging",
              skipReview: true,
              fastMode: true,
            });
            NodeFS.writeFileSync(NodePath.join(questionItem.worktreePath!, "q.txt"), "q\n");
            const shell = world.shells.get(questionItem.workerThreadId!)!;
            world.shells.set(questionItem.workerThreadId!, {
              ...shell,
              hasPendingUserInput: true,
            });
            yield* settleTurn(world, {
              threadId: questionItem.workerThreadId!,
              messageId: questionItem.promptMessageId!,
              state: "completed",
              reply: "Waiting for answer.\nAGENT_STOP",
            });
            yield* drainSettled;
            assert.strictEqual(
              (yield* getItem(questionItem.itemId)).status,
              "working",
              "stays working while Builder question card is open",
            );
            world.shells.set(questionItem.workerThreadId!, {
              ...world.shells.get(questionItem.workerThreadId!)!,
              hasPendingUserInput: false,
            });
            yield* drainSettled;
            assert.strictEqual((yield* getItem(questionItem.itemId)).status, "ready-to-release");
          }),
        { typecheck },
      );
    },
  );

  it.effect(
    "handles Review next (resumeReviewId) skipping straight to Staged and mid-review toggle continuing active round",
    () =>
      withRealRepo((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          yield* boards.updateBoard({ projectId, releaseApproval: "manual", autoDequeue: true });

          // Start a normal item and open review round 1.
          const item = yield* startCustomItem(world, {
            title: "Review next and mid-review toggle",
          });
          NodeFS.writeFileSync(NodePath.join(item.worktreePath!, "feature.txt"), "v1\n");
          const review1 = yield* handInAndOpenReview(world, item.itemId);

          // Toggle skipReview ON mid-review -> active review round continues untouched.
          yield* boards.updateItem({ itemId: item.itemId, skipReview: true });
          const duringReview = yield* getItem(item.itemId);
          assert.strictEqual(duringReview.status, "reviewing");
          assert.strictEqual(duringReview.activeReviewId, review1.reviewId);
          const midNotes = (yield* listItemNotes(item.itemId)).map((note) => note.text);
          assert.isTrue(midNotes.some((text) => text.includes("current review round continues")));

          // Pull active reviewing item back to queue with autoDequeue paused -> sets resumeReviewId ("Review next").
          yield* boards.moveItem({
            itemId: item.itemId,
            beforeItemId: null,
            pauseAutoDequeue: true,
          });
          const queued = yield* getItem(item.itemId);
          assert.strictEqual(queued.status, "queued");
          assert.strictEqual(queued.resumeReviewId, review1.reviewId);

          // Start it with unchanged brief/checkout -> skips opening round 2 and moves straight to Staged!
          yield* boards.startItem(item.itemId);
          yield* scheduler.drain;
          yield* scheduler.drain;
          const staged = yield* getItem(item.itemId);
          assert.strictEqual(staged.status, "ready-to-release");
          assert.isUndefined(staged.resumeReviewId);
          assert.lengthOf(
            yield* store.listItemReviews(item.itemId),
            1,
            "no fresh Reviewer round was opened",
          );
          const stagedNotes = (yield* listItemNotes(item.itemId)).map((note) => note.text);
          assert.isTrue(
            stagedNotes.some((text) => text.includes("Review skipped — moved straight to Staged")),
          );

          // If brief changes on a queued Review next skipReview item, Builder runs first, then stages.
          yield* boards.updateBoard({ projectId, autoDequeue: true });
          const item2 = yield* startCustomItem(world, {
            title: "Review next changed brief",
          });
          NodeFS.writeFileSync(NodePath.join(item2.worktreePath!, "b.txt"), "v1\n");
          yield* handInAndOpenReview(world, item2.itemId);
          yield* boards.updateItem({ itemId: item2.itemId, skipReview: true });
          yield* boards.moveItem({
            itemId: item2.itemId,
            beforeItemId: null,
            pauseAutoDequeue: true,
          });
          yield* boards.updateItem({
            itemId: item2.itemId,
            description: "[inspection] Updated brief requires Builder pass first.",
          });
          const queuedChanged = yield* getItem(item2.itemId);
          assert.isUndefined(queuedChanged.resumeReviewId, "brief edit drops Review next");
          yield* boards.startItem(item2.itemId);
          yield* scheduler.drain;
          yield* scheduler.drain;
          const workingChanged = yield* getItem(item2.itemId);
          assert.strictEqual(workingChanged.status, "working");
          assert.ok(workingChanged.promptMessageId);
          yield* settleTurn(world, {
            threadId: workingChanged.workerThreadId!,
            messageId: workingChanged.promptMessageId,
            state: "completed",
            reply: "Applied updated brief.\nAGENT_STOP",
          });
          yield* drainSettled;
          assert.strictEqual((yield* getItem(item2.itemId)).status, "ready-to-release");
          assert.lengthOf(yield* store.listItemReviews(item2.itemId), 1);
        }),
      ),
  );

  it.effect(
    "preserves mergeGroupId on skipReview staging and never auto-merges a group with a skipReview member on an auto board",
    () =>
      withRealRepo((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          yield* boards.updateBoard({
            projectId,
            maxConcurrentAgents: 2,
            releaseApproval: "auto",
            autoReleaseReview: false,
          });
          const a = yield* startCustomItem(world, {
            title: "Group member A (skipReview)",
            skipReview: true,
          });
          const b = yield* startCustomItem(world, {
            title: "Group member B (skipReview)",
            skipReview: true,
          });
          yield* boards.setMergeGroup(
            { itemId: a.itemId, itemIds: [b.itemId], reason: "Ship together" },
            { kind: "owner" },
          );
          NodeFS.writeFileSync(NodePath.join(a.worktreePath!, "a.txt"), "a\n");
          NodeFS.writeFileSync(NodePath.join(b.worktreePath!, "b.txt"), "b\n");
          yield* settleTurn(world, {
            threadId: a.workerThreadId!,
            messageId: a.promptMessageId!,
            state: "completed",
            reply: "A done.\nAGENT_STOP",
          });
          yield* settleTurn(world, {
            threadId: b.workerThreadId!,
            messageId: b.promptMessageId!,
            state: "completed",
            reply: "B done.\nAGENT_STOP",
          });
          yield* drainSettled;
          yield* scheduler.drain;

          const stagedA = yield* getItem(a.itemId);
          const stagedB = yield* getItem(b.itemId);
          assert.strictEqual(stagedA.status, "ready-to-release");
          assert.strictEqual(stagedB.status, "ready-to-release");
          assert.ok(stagedA.mergeGroupId && stagedA.mergeGroupId === stagedB.mergeGroupId);
          assert.isNull(stagedA.releaseApprovedAt, "group with skipReview does not auto-merge");
          assert.isNull(stagedB.releaseApprovedAt, "group with skipReview does not auto-merge");

          // Explicit owner shipping lands the whole group cleanly.
          yield* boards.shipRelease({ projectId, itemIds: [a.itemId, b.itemId] });
          yield* scheduler.drain;
          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(a.itemId)).status, "done");
          assert.strictEqual((yield* getItem(b.itemId)).status, "done");
        }),
      ),
  );

  it.effect(
    "ships skipReview items cleanly via ship_release and Merge anyway, enforces admission checks and autoReleaseReview audit (no zero-drift shortcut), and handles send-back rework",
    () =>
      withRealRepo((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          // Auto-merge ON + Release Agent ON + zero drift on main -> tests that skipReview still
          // runs the Release Agent audit instead of taking zero-drift fast-forward!
          yield* boards.updateBoard({
            projectId,
            releaseApproval: "auto",
            autoReleaseReview: true,
          });

          const audited = yield* startCustomItem(world, {
            title: "Audited skipReview release",
            skipReview: true,
          });
          NodeFS.writeFileSync(NodePath.join(audited.worktreePath!, "audited.txt"), "v1\n");
          yield* submitInspected({ threadId: audited.workerThreadId!, summary: "Ready." });
          yield* settleTurn(world, {
            threadId: audited.workerThreadId!,
            messageId: audited.promptMessageId!,
            state: "completed",
          });
          yield* drainSettled;
          assert.strictEqual((yield* getItem(audited.itemId)).status, "ready-to-release");

          // Admission check: planting an untracked archive in the worktree blocks shipping at admission!
          NodeFS.writeFileSync(NodePath.join(audited.worktreePath!, "leak.zip"), "bad");
          yield* boards.shipRelease({ projectId, itemIds: [audited.itemId] });
          yield* scheduler.drain;
          const archiveBlocked = yield* getItem(audited.itemId);
          assert.strictEqual(archiveBlocked.status, "needs-you");
          assert.include(archiveBlocked.attention?.message ?? "", "leak.zip");

          // Clean up archive, plant an unrequested docs screenshot -> also blocked at admission!
          NodeFS.unlinkSync(NodePath.join(audited.worktreePath!, "leak.zip"));
          const badDocsDir = NodePath.join(audited.worktreePath!, "docs/tmp");
          NodeFS.mkdirSync(badDocsDir, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(badDocsDir, "snap.png"), "png");
          yield* boards.retryItem(audited.itemId, "front");
          yield* scheduler.drain;
          const docsBlocked = yield* getItem(audited.itemId);
          assert.strictEqual(docsBlocked.status, "needs-you");
          assert.include(docsBlocked.attention?.message ?? "", "docs/tmp/snap.png");

          // Clean up screenshot and retry merge -> MUST spawn Release Agent audit (no zero-drift fast-forward!).
          NodeFS.rmSync(badDocsDir, { recursive: true, force: true });
          yield* boards.retryItem(audited.itemId, "front");
          yield* scheduler.drain;
          yield* scheduler.drain;
          const auditing = yield* getItem(audited.itemId);
          const auditNotes = (yield* listItemNotes(audited.itemId)).map((n) => n.text);
          assert.strictEqual(
            auditing.status,
            "merging",
            `unexpected status=${auditing.status}, notes=${auditNotes.join(" | ")}`,
          );
          assert.ok(
            auditing.releaseThreadId &&
              auditing.releaseThreadId.startsWith(VIBE_RELEASE_THREAD_ID_PREFIX),
            "autoReleaseReview=true must run Release Agent audit, not zero-drift fast-forward",
          );
          assert.isTrue(
            turnStarts(world).some((t) => t.threadId === auditing.releaseThreadId),
            "Release Agent turn was dispatched",
          );

          // Release Agent requests changes -> returns to Builder cleanly; owner turns skipReview OFF
          // and Builder's rework goes through normal Reviewer stage!
          yield* boards.submitReleaseDecision({
            threadId: auditing.releaseThreadId,
            verdict: "request_changes",
            summary: "Add a trailing comment in audited.txt.",
            issues: "Add a comment line.",
          });
          yield* settleTurn(world, {
            threadId: auditing.releaseThreadId,
            messageId: auditing.releasePromptMessageId!,
            state: "completed",
          });
          yield* drainSettled;
          yield* scheduler.drain; // dispatches Builder rework prompt
          const rework = yield* getItem(audited.itemId);
          assert.strictEqual(rework.status, "working");
          assert.ok(rework.promptMessageId);

          yield* boards.updateItem({ itemId: audited.itemId, skipReview: false });
          NodeFS.appendFileSync(NodePath.join(rework.worktreePath!, "audited.txt"), "// fixed\n");
          yield* submitInspected({ threadId: rework.workerThreadId!, summary: "Fixed." });
          yield* settleTurn(world, {
            threadId: rework.workerThreadId!,
            messageId: rework.promptMessageId,
            state: "completed",
          });
          yield* drainSettled;
          yield* scheduler.drain;
          const reviewingRework = yield* getItem(audited.itemId);
          assert.strictEqual(
            reviewingRework.status,
            "reviewing",
            "turning skipReview off routes rework through Reviewer",
          );
          const reworkReview = Option.getOrThrow(
            yield* store.getReview(reviewingRework.activeReviewId as never),
          );
          assert.isTrue(reworkReview.reviewerThreadId.startsWith(VIBE_REVIEW_THREAD_ID_PREFIX));
          yield* gradeAndSettle(world, reworkReview, passingGrades);
          // Rework passed review with skipReview off, so on an auto zero-drift board it lands cleanly.
          yield* scheduler.drain;
          yield* scheduler.drain;
          const auditedAgain = yield* getItem(audited.itemId);
          if (
            auditedAgain.status === "merging" &&
            auditedAgain.releaseThreadId &&
            auditedAgain.releasePromptMessageId
          ) {
            yield* boards.submitReleaseDecision({
              threadId: auditedAgain.releaseThreadId,
              verdict: "approve",
              summary: "Looks good.",
            });
            yield* settleTurn(world, {
              threadId: auditedAgain.releaseThreadId,
              messageId: auditedAgain.releasePromptMessageId,
              state: "completed",
            });
            yield* drainSettled;
          }
          assert.strictEqual((yield* getItem(audited.itemId)).status, "done");

          // Now verify: direct merge when autoReleaseReview=false, reject_release round-trip, and Merge anyway on a held skipReview item!
          yield* boards.updateBoard({
            projectId,
            releaseApproval: "auto",
            autoReleaseReview: false,
          });
          const heldItem = yield* startCustomItem(world, {
            title: "Held skipReview merge anyway",
            skipReview: true,
          });
          NodeFS.writeFileSync(NodePath.join(heldItem.worktreePath!, "held.txt"), "v1\n");
          yield* boards.setMergeAfter(
            { itemId: heldItem.itemId, condition: { kind: "release" }, reason: "Hold for owner" },
            { kind: "owner" },
          );
          yield* submitInspected({ threadId: heldItem.workerThreadId!, summary: "Done." });
          yield* settleTurn(world, {
            threadId: heldItem.workerThreadId!,
            messageId: heldItem.promptMessageId!,
            state: "completed",
          });
          yield* drainSettled;
          const stagedHeld = yield* getItem(heldItem.itemId);
          assert.strictEqual(stagedHeld.status, "ready-to-release");
          assert.ok(stagedHeld.mergeAfter);

          // Reject release returns it to Builder, keeping skipReview on so next hand-in stages again.
          yield* boards.rejectReleaseItem({ itemId: heldItem.itemId, feedback: "Polish copy." });
          yield* scheduler.drain;
          const rejectedWorking = yield* getItem(heldItem.itemId);
          assert.strictEqual(rejectedWorking.status, "working");
          assert.isTrue(rejectedWorking.skipReview);
          NodeFS.writeFileSync(NodePath.join(rejectedWorking.worktreePath!, "held.txt"), "v2\n");
          yield* submitInspected({
            threadId: rejectedWorking.workerThreadId!,
            summary: "Polished.",
          });
          yield* settleTurn(world, {
            threadId: rejectedWorking.workerThreadId!,
            messageId: rejectedWorking.promptMessageId!,
            state: "completed",
          });
          yield* drainSettled;
          const reStaged = yield* getItem(heldItem.itemId);
          assert.strictEqual(reStaged.status, "ready-to-release");
          assert.ok(reStaged.mergeAfter);

          // Merge anyway ships cleanly without hitting missing-review releaseBlockers and lands directly (autoReleaseReview=false).
          yield* boards.mergeAnyway(
            { itemId: heldItem.itemId, expectedSetAt: reStaged.mergeAfter.setAt },
            { kind: "owner" },
          );
          yield* scheduler.drain;
          yield* scheduler.drain;
          const landed = yield* getItem(heldItem.itemId);
          assert.strictEqual(landed.status, "done");
          assert.ok(landed.mergedCommit);
          assert.strictEqual(
            runGit(world.workspaceRoot, ["show", "main:held.txt"]).stdout.trim(),
            "v2",
          );
        }),
      ),
  );
});
