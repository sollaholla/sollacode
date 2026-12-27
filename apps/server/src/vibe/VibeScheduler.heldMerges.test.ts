// @effect-diagnostics nodeBuiltinImport:off - The worktree test builds a throwaway git repository in a temp directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DEFAULT_SERVER_SETTINGS, VibeReleaseId, ThreadId, VibeItemId } from "@t3tools/contracts";
import {
  describeVibeStuckWait,
  findVibeStuckWaits,
  isVibeMergeCancelled,
  isVibeContained,
  vibeContainedIn,
} from "@t3tools/shared/vibe";
import { ticketWaitsFor } from "../voice/voiceWorkspace.ts";
import { vi } from "vite-plus/test";
import { driveOf, listSpacePromises, openSpaceClaim } from "./spacePromises.ts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Clock from "effect/Clock";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ServerSettingsService } from "../serverSettings.ts";
import { ServerConfig } from "../config.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { VibeStore, type VibeItemRecord } from "../persistence/Services/VibeStore.ts";
import { VibeBoards } from "./VibeBoards.ts";
import { VIBE_MERGE_STALL_MS, VibeScheduler, VIBE_POLL_INTERVAL_MS } from "./VibeScheduler.ts";
import {
  type World,
  fakeBackupDrive,
  getItem,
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
  startItem,
  turnStarts,
} from "./VibeScheduler.test-fixture.ts";

describe("VibeScheduler merges held on purpose", () => {
  type Services =
    | VibeBoards
    | VibeScheduler
    | VibeStore
    | SqlClient.SqlClient
    | OrchestrationEngineService
    | ProjectionSnapshotQuery;

  const owner = { kind: "owner" } as const;
  const chat = {
    kind: "chat",
    threadId: ThreadId.make("chat-release-planning"),
    title: "Plan the spring release",
  } as const;

  const git = (cwd: string, ...args: Array<string>) => {
    const result = runGit(cwd, args);
    assert.strictEqual(result.exitCode, 0, result.stderr);
    return result.stdout.trim();
  };

  /** A board with two agents over a real repository. Each `boot` is one run of the app. */
  const heldMerges = <A, E>(
    releaseApproval: "auto" | "manual",
    test: (
      world: World,
      boot: <B, F>(run: Effect.Effect<B, F, Services>) => Effect.Effect<B, F>,
      backupWorktreesDir: string,
    ) => Effect.Effect<A, E>,
    options: { readonly backup?: boolean } = {},
  ) => {
    const world = newWorld();
    const scratch = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-held-merges-")),
    );
    world.workspaceRoot = NodePath.join(scratch, "repo");
    makeRepository(world.workspaceRoot);
    const worktreesDir = NodePath.join(scratch, "default-worktrees");
    const backupWorktreesDir = NodePath.join(scratch, "backup-worktrees");
    const withBackup = options.backup
      ? Layer.mergeAll(
          Layer.succeed(ServerConfig, {
            attachmentsDir: NodePath.join(scratch, "state", "attachments"),
            worktreesDir,
            stateDir: NodePath.join(scratch, "state"),
            baseDir: NodePath.join(scratch, "state"),
          } as never),
          Layer.mock(ServerSettingsService)({
            getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, backupWorktreesDir }),
          }),
        )
      : Layer.empty;
    const boot = <B, F>(run: Effect.Effect<B, F, Services>) =>
      run.pipe(
        Effect.provide(
          makeLayer(world, {
            realGit: true,
            databasePath: NodePath.join(scratch, "board.sqlite"),
            ...(options.backup ? { worktreesDir } : {}),
          }).pipe(Layer.provideMerge(withBackup)),
        ),
        Effect.orDie,
      ) as Effect.Effect<B, F>;
    return boot(
      Effect.gen(function* () {
        const boards = yield* setUp;
        yield* boards.updateBoard({
          projectId,
          maxConcurrentAgents: 2,
          autoReleaseReview: false,
          releaseApproval,
        });
      }),
    ).pipe(
      Effect.andThen(test(world, boot, backupWorktreesDir)),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true }))),
    );
  };

  const queue = (title: string) =>
    Effect.flatMap(VibeBoards, (boards) =>
      boards.createItem({
        projectId,
        title,
        description: "[inspection] Inspect the settings page source.",
      }),
    );

  /** Passes the review of an item that is being built, leaving one new file in its branch. */
  const passReview = Effect.fn("test.passReview")(function* (world: World, itemId: VibeItemId) {
    const { worktreePath } = yield* getItem(itemId);
    assert.ok(worktreePath);
    NodeFS.writeFileSync(NodePath.join(worktreePath, `${itemId}.txt`), "Acme\n");
    const review = yield* handInAndOpenReview(world, itemId);
    yield* gradeAndSettle(world, review, passingGrades);
  });

  /** A ticket that passed its review and waits in Staged. */
  const stagedItem = Effect.fn("test.stagedItem")(function* (world: World, title: string) {
    const { itemId } = yield* startItem(world, title);
    yield* passReview(world, itemId);
    const staged = yield* getItem(itemId);
    assert.strictEqual(staged.status, "ready-to-release");
    return staged;
  });

  const passes = Effect.gen(function* () {
    const scheduler = yield* VibeScheduler;
    for (let pass = 0; pass < 4; pass += 1) yield* scheduler.drain;
  });

  const slotHolderIds = Effect.flatMap(VibeBoards, (boards) =>
    Effect.map(boards.slotHolders(), (holders) => holders.map((holder) => holder.itemId)),
  );

  const notesOf = (itemId: VibeItemId) =>
    Effect.flatMap(VibeStore, (store) =>
      Effect.map(store.listItemNotes(itemId, 50), (notes) => notes.map((note) => note.text)),
    );

  const promptsOf = (world: World, item: { readonly workerThreadId: ThreadId | null }) =>
    turnStarts(world).filter((turn) => turn.threadId === item.workerThreadId).length;

  const landedOnMain = (world: World, itemId: VibeItemId) =>
    runGit(world.workspaceRoot, ["cat-file", "-e", `main:${itemId}.txt`]).exitCode === 0;

  const assertHeld = Effect.fn("test.assertHeld")(function* (world: World, itemId: VibeItemId) {
    const boards = yield* VibeBoards;
    const held = yield* getItem(itemId);
    assert.strictEqual(held.status, "ready-to-release");
    assert.isNull(held.attention);
    assert.notInclude(yield* slotHolderIds, itemId);
    assert.isFalse(landedOnMain(world, itemId));
    const snapshot = yield* boards.snapshot(projectId);
    const counts = (yield* boards.overview).boards.find(
      (board) => board.projectId === projectId,
    )?.counts;
    assert.ok(counts);
    assert.strictEqual(counts.needsYou, 0);
    assert.strictEqual(counts.readyToRelease ?? 0, 0);
    assert.ok(snapshot.items.find((item) => item.itemId === itemId)?.mergeAfter);
    return held;
  });

  it.effect(
    "merges a passed ticket by itself after another lands, across a restart, without a slot or a new round",
    () =>
      heldMerges("auto", (world, boot) =>
        Effect.gen(function* () {
          const ids = yield* boot(
            Effect.gen(function* () {
              const boards = yield* VibeBoards;
              const waiting = yield* startItem(world, "Show the new field");
              const first = yield* startItem(world, "Add shared schema");
              const held = yield* boards.setMergeAfter(
                {
                  itemId: waiting.itemId,
                  condition: { kind: "items", itemIds: [first.itemId] },
                  reason: "needs the new field",
                },
                owner,
              );
              // Its build carries on.
              assert.strictEqual(held.status, "working");
              yield* passReview(world, waiting.itemId);
              yield* assertHeld(world, waiting.itemId);

              // Both places are free for others.
              const other = yield* queue("Tidy the footer");
              yield* passes;
              assert.sameMembers([...(yield* slotHolderIds)], [first.itemId, other.itemId]);
              assert.include(
                (yield* notesOf(waiting.itemId)).join("\n"),
                "Merges after Add shared schema: needs the new field",
              );
              return { waiting: waiting.itemId, first: first.itemId };
            }),
          );
          yield* boot(
            Effect.gen(function* () {
              yield* passes;
              const held = yield* assertHeld(world, ids.waiting);
              const prompts = promptsOf(world, held);
              yield* passReview(world, ids.first);
              yield* passes;
              assert.strictEqual((yield* getItem(ids.first)).status, "done");
              const merged = yield* getItem(ids.waiting);
              assert.strictEqual(merged.status, "done");
              assert.strictEqual(merged.reviewRound, held.reviewRound);
              assert.strictEqual(promptsOf(world, merged), prompts);
              assert.isTrue(landedOnMain(world, ids.first));
              assert.isTrue(landedOnMain(world, ids.waiting));
              assert.isNull(merged.mergeAfter ?? null);
              // It landed on top of the ticket it waited for.
              const first = yield* getItem(ids.first);
              git(
                world.workspaceRoot,
                "merge-base",
                "--is-ancestor",
                first.mergedCommit!,
                merged.mergedCommit!,
              );
            }),
          );
        }),
      ),
  );

  it.effect(
    "puts a ticket through the Release Agent's check after its hold, and stops one under way",
    () =>
      heldMerges("auto", (world, boot) =>
        boot(
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            yield* boards.updateBoard({ projectId, autoReleaseReview: true });
            const waiting = yield* startItem(world, "Show the new field");
            const first = yield* startItem(world, "Add shared schema");
            yield* boards.setMergeAfter(
              { itemId: waiting.itemId, condition: { kind: "items", itemIds: [first.itemId] } },
              owner,
            );
            yield* passReview(world, waiting.itemId);
            yield* passes;
            assert.isNull((yield* assertHeld(world, waiting.itemId)).releaseThreadId);

            yield* passReview(world, first.itemId);
            yield* passes;
            assert.strictEqual((yield* getItem(first.itemId)).status, "done");
            // The target branch moved, so the ticket that waited is audited before it lands.
            const audited = yield* getItem(waiting.itemId);
            assert.strictEqual(audited.status, "merging");
            assert.ok(audited.releaseThreadId);
            assert.isFalse(landedOnMain(world, waiting.itemId));

            // Holding it again stops that check without asking anything of the owner.
            const interrupts = () =>
              world.commands.filter(
                (command) =>
                  command.type === "thread.turn.interrupt" &&
                  command.threadId === audited.releaseThreadId,
              ).length;
            yield* settleTurn(world, {
              threadId: audited.releaseThreadId,
              messageId: audited.releasePromptMessageId!,
              state: "running",
            });
            assert.strictEqual(interrupts(), 0);
            yield* boards.setMergeAfter(
              { itemId: waiting.itemId, condition: { kind: "release" } },
              chat,
            );
            assert.strictEqual(interrupts(), 1);
            yield* passes;
            yield* assertHeld(world, waiting.itemId);

            yield* boards.liftMergeAfter(waiting.itemId, owner);
            yield* passes;
            const again = yield* getItem(waiting.itemId);
            assert.strictEqual(again.status, "merging");
            assert.ok(again.releaseThreadId);
            yield* boards.submitReleaseDecision({
              threadId: again.releaseThreadId,
              verdict: "approve",
              summary: "Checked the merged result.",
            });
            yield* passes;
            const merged = yield* getItem(waiting.itemId);
            assert.strictEqual(merged.status, "done");
            assert.strictEqual(merged.reviewRound, audited.reviewRound);
            assert.isTrue(landedOnMain(world, waiting.itemId));
          }),
        ),
      ),
  );

  it.effect("merges after a time that passed while the app was closed", () =>
    heldMerges("auto", (world, boot) =>
      Effect.gen(function* () {
        const itemId = yield* boot(
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const item = yield* startItem(world, "Announce the sale");
            const at = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 6 }));
            for (const bad of ["2026-06-02T09:00:00", "2026-01-01T09:00:00Z", "soon"]) {
              const refused = yield* Effect.flip(
                boards.setMergeAfter(
                  { itemId: item.itemId, condition: { kind: "time", at: bad } },
                  owner,
                ),
              );
              assert.strictEqual(refused._tag, "VibeInvalidRequestError");
            }
            yield* boards.setMergeAfter(
              { itemId: item.itemId, condition: { kind: "time", at } },
              owner,
            );
            yield* passReview(world, item.itemId);
            yield* passes;
            yield* assertHeld(world, item.itemId);
            return item.itemId;
          }),
        );
        yield* TestClock.adjust(Duration.hours(12));
        yield* boot(
          Effect.gen(function* () {
            // Nothing else is on the board to wake it.
            yield* passes;
            assert.strictEqual((yield* getItem(itemId)).status, "done");
            assert.isTrue(landedOnMain(world, itemId));
          }),
        );
      }),
    ),
  );

  it.effect("merges when its time comes on a quiet board, on the scheduler's own timer", () =>
    heldMerges("auto", (world, boot) =>
      boot(
        Effect.scoped(
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;
            const { itemId } = yield* startItem(world, "Announce the sale");
            const at = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 1 }));
            yield* boards.setMergeAfter({ itemId, condition: { kind: "time", at } }, owner);
            yield* passReview(world, itemId);
            yield* passes;
            yield* scheduler.start();
            yield* TestClock.adjust(Duration.seconds(50));
            yield* assertHeld(world, itemId);

            // Only the clock moves from here on. Git runs in real time between the ticks.
            const liveClock = Clock.Clock.defaultValue();
            const deadline = (yield* liveClock.currentTimeMillis) + 20_000;
            while (
              (yield* getItem(itemId)).status !== "done" &&
              (yield* liveClock.currentTimeMillis) < deadline
            ) {
              yield* TestClock.adjust(Duration.millis(VIBE_POLL_INTERVAL_MS));
              yield* liveClock.sleep(Duration.millis(20));
            }
            assert.strictEqual((yield* getItem(itemId)).status, "done");
            assert.isTrue(landedOnMain(world, itemId));
            assert.isAtLeast(yield* Clock.currentTimeMillis, Date.parse(at));
          }),
        ),
      ),
    ),
  );

  it.effect("merges once released, and a paused board lands it only when it runs again", () =>
    heldMerges("auto", (world, boot) =>
      Effect.gen(function* () {
        const itemId = yield* boot(
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const item = yield* startItem(world, "Switch the logo");
            yield* boards.setMergeAfter(
              { itemId: item.itemId, condition: { kind: "release" } },
              chat,
            );
            yield* passReview(world, item.itemId);
            return item.itemId;
          }),
        );
        yield* boot(
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            yield* passes;
            yield* assertHeld(world, itemId);
            yield* boards.updateBoard({ projectId, status: "paused" });
            const lifted = yield* boards.liftMergeAfter(itemId, owner);
            assert.strictEqual(lifted.status, "ready-to-release");
            assert.ok(lifted.mergeAfter?.metAt);
            yield* passes;
            assert.isFalse(landedOnMain(world, itemId));
            yield* boards.updateBoard({ projectId, status: "running" });
            yield* passes;
            assert.strictEqual((yield* getItem(itemId)).status, "done");
          }),
        );
      }),
    ),
  );

  it.effect("holds, changes and lifts at every stage without disturbing earlier work", () =>
    heldMerges("manual", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const store = yield* VibeStore;
          const building = yield* startItem(world, "Building work");
          const target = yield* startItem(world, "Add shared schema");
          const first = { kind: "items", itemIds: [target.itemId] } as const;
          const cycleHold = Effect.fn("test.cycleHold")(function* (itemId: VibeItemId) {
            const before = yield* getItem(itemId);
            const prompts = turnStarts(world).length;
            const set = yield* boards.setMergeAfter({ itemId, condition: first }, owner);
            assert.strictEqual(set.mergeAfter?.condition.kind, "items");
            const changed = yield* boards.setMergeAfter(
              { itemId, condition: { kind: "release" }, reason: "launch day" },
              chat,
            );
            assert.strictEqual(changed.mergeAfter?.condition.kind, "release");
            assert.strictEqual(changed.mergeAfter?.reason, "launch day");
            assert.deepStrictEqual(changed.mergeAfter?.setBy, chat);
            const lifted = yield* boards.liftMergeAfter(itemId, owner);
            assert.isUndefined(lifted.mergeAfter);
            const after = yield* getItem(itemId);
            assert.strictEqual(after.status, before.status);
            assert.strictEqual(after.reviewRound, before.reviewRound);
            assert.strictEqual(after.promptMessageId, before.promptMessageId);
            assert.strictEqual(after.activeReviewId, before.activeReviewId);
            assert.strictEqual(turnStarts(world).length, prompts);
            assert.isFalse(world.commands.some((c) => c.type === "thread.turn.interrupt"));
            const again = yield* Effect.flip(boards.liftMergeAfter(itemId, owner));
            assert.include(again._tag, "VibeInvalidRequestError");
          });

          yield* cycleHold((yield* queue("Queued work")).itemId);
          yield* cycleHold(building.itemId);
          NodeFS.writeFileSync(
            NodePath.join(building.worktreePath!, `${building.itemId}.txt`),
            "Acme\n",
          );
          const review = yield* handInAndOpenReview(world, building.itemId);
          yield* cycleHold(building.itemId);
          yield* gradeAndSettle(world, review, passingGrades);
          const staged = yield* getItem(building.itemId);
          assert.strictEqual(staged.status, "ready-to-release");
          yield* cycleHold(building.itemId);

          // Merging: it stops as Cancel merge does, and goes on when the hold is lifted.
          yield* boards.shipRelease({ projectId, itemIds: [building.itemId] });
          const merging = yield* getItem(building.itemId);
          assert.strictEqual(merging.status, "merging");
          const headBefore = git(merging.worktreePath!, "rev-parse", "HEAD");
          const parked = yield* boards.setMergeAfter(
            { itemId: building.itemId, condition: { kind: "release" } },
            chat,
          );
          assert.strictEqual(parked.status, "ready-to-release");
          assert.isNull(parked.attention);
          yield* passes;
          const held = yield* assertHeld(world, building.itemId);
          assert.strictEqual(held.releaseApprovedAt, merging.releaseApprovedAt);
          assert.strictEqual(git(merging.worktreePath!, "rev-parse", "HEAD"), headBefore);
          const [release] = yield* store.listRecentAndActiveReleases(projectId, 5);
          assert.strictEqual(release?.status, "changes-requested");
          yield* boards.setMergeAfter({ itemId: building.itemId, condition: first }, owner);
          const resumed = yield* boards.liftMergeAfter(building.itemId, owner);
          assert.strictEqual(resumed.status, "merging");

          // A cancelled merge can be held too, which clears what it asked of the owner.
          const cancelled = yield* boards.cancelMerge(building.itemId, owner);
          assert.strictEqual(cancelled.status, "needs-you");
          const heldAgain = yield* boards.setMergeAfter(
            { itemId: building.itemId, condition: { kind: "release" } },
            owner,
          );
          assert.strictEqual(heldAgain.status, "ready-to-release");
          yield* assertHeld(world, building.itemId);
          yield* boards.liftMergeAfter(building.itemId, owner);
          yield* passes;
          assert.strictEqual((yield* getItem(building.itemId)).status, "done");
          const done = yield* Effect.flip(
            boards.setMergeAfter(
              { itemId: building.itemId, condition: { kind: "release" } },
              owner,
            ),
          );
          assert.include(done._tag, "VibeInvalidRequestError");
          assert.strictEqual((yield* store.listRecentAndActiveReleases(projectId, 5)).length, 1);
        }),
      ),
    ),
  );

  it.effect("waits for every ticket it names, even one that landed and was cleared", () =>
    heldMerges("auto", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const waiting = yield* startItem(world, "Show both fields");
          const one = yield* startItem(world, "Add the first field");
          const two = yield* queue("Add the second field");
          const held = yield* boards.setMergeAfter(
            {
              itemId: waiting.itemId,
              condition: { kind: "items", itemIds: [one.itemId, two.itemId, one.itemId] },
            },
            owner,
          );
          assert.lengthOf(
            held.mergeAfter?.condition.kind === "items" ? held.mergeAfter.condition.targets : [],
            2,
          );
          yield* passReview(world, waiting.itemId);
          yield* passes;
          yield* passReview(world, one.itemId);
          yield* passes;
          assert.strictEqual((yield* getItem(one.itemId)).status, "done");
          yield* boards.clearDone({ projectId });
          yield* passes;
          yield* assertHeld(world, waiting.itemId);
          yield* passReview(world, two.itemId);
          yield* passes;
          assert.strictEqual((yield* getItem(waiting.itemId)).status, "done");
        }),
      ),
    ),
  );

  it.effect("needs the owner, by name, when the ticket it waits for is deleted", () =>
    heldMerges("auto", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const waiting = yield* startItem(world, "Show the new field");
          const early = yield* startItem(world, "Document the field");
          const target = yield* queue("Add shared schema");
          for (const { itemId } of [waiting, early]) {
            yield* boards.setMergeAfter(
              { itemId, condition: { kind: "items", itemIds: [target.itemId] } },
              owner,
            );
          }
          // Keeps the ticket it waits for queued, so it can be deleted.
          yield* boards.updateBoard({ projectId, maxConcurrentAgents: 1 });
          yield* passReview(world, waiting.itemId);
          yield* boards.deleteItem(target.itemId);
          yield* passes;
          const stopped = yield* getItem(waiting.itemId);
          assert.strictEqual(stopped.status, "needs-you");
          assert.strictEqual(stopped.attention?.kind, "merge-blocked");
          assert.include(stopped.attention?.message ?? "", '"Add shared schema"');
          assert.isFalse(isVibeMergeCancelled(stopped));
          assert.isFalse(landedOnMain(world, waiting.itemId));
          // Work that is not finished yet is left alone.
          assert.strictEqual((yield* getItem(early.itemId)).status, "working");
          assert.include(
            (yield* notesOf(early.itemId)).join("\n"),
            '"Add shared schema" was deleted or given up',
          );

          const retried = yield* boards.retryItem(waiting.itemId, "front");
          assert.strictEqual(retried.status, "merging");
          yield* passes;
          assert.strictEqual((yield* getItem(waiting.itemId)).status, "done");
        }),
      ),
    ),
  );

  it.effect("waits again for a ticket that was given up and then retried", () =>
    heldMerges("auto", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const store = yield* VibeStore;
          const waiting = yield* startItem(world, "Show the new field");
          const target = yield* startItem(world, "Add shared schema");
          const targetState = Effect.map(getItem(waiting.itemId), ({ mergeAfter }) =>
            mergeAfter?.condition.kind === "items"
              ? mergeAfter.condition.targets.map(({ state }) => state)
              : null,
          );
          yield* boards.setMergeAfter(
            { itemId: waiting.itemId, condition: { kind: "items", itemIds: [target.itemId] } },
            owner,
          );
          const before = yield* getItem(target.itemId);
          yield* store.saveItem({
            ...before,
            status: "needs-you",
            attention: {
              kind: "reviewer-edit-cancelled",
              message: "You cancelled the paused review.",
              at: before.updatedAt,
            },
          });
          yield* boards.reconcileMergeWaits(projectId);
          assert.deepStrictEqual(yield* targetState, ["gone"]);

          // Retried: it cannot be held after the ticket that waits for it, even before the next pass.
          yield* store.saveItem(before);
          const circle = yield* Effect.flip(
            boards.setMergeAfter(
              { itemId: target.itemId, condition: { kind: "items", itemIds: [waiting.itemId] } },
              owner,
            ),
          );
          assert.include("detail" in circle ? circle.detail : "", "Dependency cycle detected");
          yield* boards.reconcileMergeWaits(projectId);
          assert.deepStrictEqual(yield* targetState, ["waiting"]);

          yield* passReview(world, waiting.itemId);
          yield* assertHeld(world, waiting.itemId);
          yield* passReview(world, target.itemId);
          yield* passes;
          assert.strictEqual((yield* getItem(waiting.itemId)).status, "done");
        }),
      ),
    ),
  );

  it.effect("says which chat stopped a merge and keeps Retry merge", () =>
    heldMerges("manual", (world, boot) =>
      Effect.gen(function* () {
        const itemId = yield* boot(
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const { itemId } = yield* stagedItem(world, "Add a footer");
            yield* boards.shipRelease({ projectId, itemIds: [itemId] });
            const stopped = yield* boards.cancelMerge(itemId, chat);
            assert.include(
              stopped.attention?.message ?? "",
              'The chat "Plan the spring release" stopped the merge into main',
            );
            assert.notInclude(stopped.attention?.message ?? "", "You cancelled");
            return itemId;
          }),
        );
        yield* boot(
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const store = yield* VibeStore;
            const reopened = yield* getItem(itemId);
            assert.deepStrictEqual(reopened.attention?.stoppedBy, chat);
            assert.isTrue(isVibeMergeCancelled(reopened));
            // A merge cancelled before the app recorded who stopped it.
            yield* store.saveItem({
              ...reopened,
              attention: {
                kind: "merge-blocked",
                message: "You cancelled the merge into main. Nothing landed.",
                at: reopened.attention!.at,
              },
            });
            const old = yield* getItem(itemId);
            assert.isUndefined(old.attention?.stoppedBy);
            assert.isTrue(isVibeMergeCancelled(old));
            const retried = yield* boards.retryItem(itemId, "front");
            assert.strictEqual(retried.status, "merging");
            yield* passes;
            assert.strictEqual((yield* getItem(itemId)).status, "done");
          }),
        );
      }),
    ),
  );

  it.effect("ships everything but held tickets, and a hold is not an approval", () =>
    heldMerges("manual", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const held = yield* stagedItem(world, "Announce the sale");
          const approved = yield* stagedItem(world, "Raise the prices");
          const plain = yield* stagedItem(world, "Tidy the footer");
          // A Staged ticket takes no place whether or not it is held.
          assert.deepStrictEqual([...(yield* slotHolderIds)], []);
          const until = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
          yield* boards.setMergeAfter(
            { itemId: held.itemId, condition: { kind: "time", at: until }, reason: "launch day" },
            owner,
          );
          yield* boards.setMergeAfter(
            {
              itemId: approved.itemId,
              condition: { kind: "time", at: until },
              mergeWhenMet: true,
            },
            owner,
          );
          const preview = yield* boards.releasePreview(projectId);
          assert.deepStrictEqual(
            preview.stagedItems.map((item) => item.itemId),
            [plain.itemId],
          );
          assert.sameMembers(
            (preview.heldItems ?? []).map((item) => item.itemId),
            [held.itemId, approved.itemId],
          );
          const shipped = yield* boards.shipRelease({ projectId });
          assert.strictEqual(shipped.shippedCount, 1);
          assert.sameMembers(
            (shipped.heldItems ?? []).map((item) => item.title),
            ["Announce the sale", "Raise the prices"],
          );
          const refused = yield* Effect.flip(
            boards.shipRelease({ projectId, itemIds: [held.itemId] }),
          );
          assert.strictEqual(refused._tag, "VibeInvalidRequestError");
          assert.include((refused as { detail: string }).detail, '"Announce the sale"');
          assert.include((refused as { detail: string }).detail, "launch day");
          yield* passes;
          assert.strictEqual((yield* getItem(plain.itemId)).status, "done");

          yield* TestClock.adjust(Duration.hours(2));
          yield* passes;
          const ordinary = yield* getItem(held.itemId);
          assert.strictEqual(ordinary.status, "ready-to-release");
          assert.isNull(ordinary.releaseApprovedAt);
          assert.isNull(ordinary.mergeAfter ?? null);
          assert.strictEqual((yield* boards.overview).boards[0]?.counts.readyToRelease, 1);
          assert.strictEqual((yield* getItem(approved.itemId)).status, "done");
        }),
      ),
    ),
  );

  /** A Staged ticket held until another one, still being built, lands. */
  const heldBehind = Effect.fn("test.heldBehind")(function* (world: World) {
    const boards = yield* VibeBoards;
    const { itemId } = yield* startItem(world, "Add new field");
    const target = yield* startItem(world, "Add shared schema");
    const { mergeAfter } = yield* boards.setMergeAfter(
      {
        itemId,
        condition: { kind: "items", itemIds: [target.itemId] },
        reason: "needs the new field.",
      },
      owner,
    );
    assert.ok(mergeAfter);
    yield* passReview(world, itemId);
    return { itemId, targetId: target.itemId, expectedSetAt: mergeAfter.setAt };
  });

  const refusalOf = <A, E>(attempt: Effect.Effect<A, E, Services>) =>
    Effect.map(Effect.flip(attempt), (error) =>
      typeof error === "object" && error !== null && "detail" in error ? String(error.detail) : "",
    );

  for (const releaseApproval of ["manual", "auto"] as const) {
    it.effect(
      `merges a held ticket anyway after the Release Agent's check, with ${releaseApproval} release`,
      () =>
        heldMerges(releaseApproval, (world, boot) =>
          boot(
            Effect.gen(function* () {
              const boards = yield* VibeBoards;
              const store = yield* VibeStore;
              yield* boards.updateBoard({ projectId, autoReleaseReview: true });
              const { itemId, targetId, expectedSetAt } = yield* heldBehind(world);
              yield* passes;
              yield* assertHeld(world, itemId);
              // Main moved on, so the merged result has to be audited.
              git(world.workspaceRoot, "commit", "--allow-empty", "--message", "Unrelated work");

              const merging = yield* boards.mergeAnyway({ itemId, expectedSetAt }, owner);
              assert.strictEqual(merging.status, "merging");
              assert.ok(merging.releaseApprovedAt);
              assert.isNull(merging.mergeAfter ?? null);
              // The owner approved it, not the board.
              const [release] = yield* store.listRecentAndActiveReleases(projectId, 5);
              assert.isFalse(release?.autoApproved);
              assert.include(
                (yield* notesOf(itemId)).join("\n"),
                "Merge approved by the owner, without waiting. It was held: Merges after Add shared schema: needs the new field.",
              );
              // Asking twice changes nothing.
              const notes = (yield* notesOf(itemId)).length;
              yield* boards.mergeAnyway({ itemId, expectedSetAt }, owner);
              assert.lengthOf(yield* notesOf(itemId), notes);

              yield* passes;
              const audited = yield* getItem(itemId);
              assert.strictEqual(audited.status, "merging");
              assert.ok(audited.releaseThreadId);
              assert.isFalse(landedOnMain(world, itemId));
              yield* boards.submitReleaseDecision({
                threadId: audited.releaseThreadId,
                verdict: "approve",
                summary: "Checked the merged result.",
              });
              yield* passes;
              assert.strictEqual((yield* getItem(itemId)).status, "done");
              assert.isTrue(landedOnMain(world, itemId));
              assert.strictEqual((yield* getItem(targetId)).status, "working");
              const done = yield* boards.mergeAnyway({ itemId, expectedSetAt }, owner);
              assert.strictEqual(done.status, "done");
            }),
          ),
        ),
    );
  }

  it.effect("sends a failed release check after Merge anyway back to the Builder", () =>
    heldMerges("manual", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          yield* boards.updateBoard({ projectId, autoReleaseReview: true });
          const held = yield* heldBehind(world);
          git(world.workspaceRoot, "commit", "--allow-empty", "--message", "Unrelated work");
          yield* boards.mergeAnyway(held, owner);
          yield* passes;
          const { releaseThreadId } = yield* getItem(held.itemId);
          assert.ok(releaseThreadId);
          yield* boards.submitReleaseDecision({
            threadId: releaseThreadId,
            verdict: "request_changes",
            summary: "The page fails without the schema.",
          });
          yield* passes;
          assert.strictEqual((yield* getItem(held.itemId)).status, "working");
          assert.isFalse(landedOnMain(world, held.itemId));
        }),
      ),
    ),
  );

  it.effect("sends a conflict after Merge anyway to the Builder, as for any shipped ticket", () =>
    heldMerges("manual", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const held = yield* heldBehind(world);
          NodeFS.writeFileSync(
            NodePath.join(world.workspaceRoot, `${held.itemId}.txt`),
            "Another version\n",
          );
          git(world.workspaceRoot, "add", "--all");
          git(world.workspaceRoot, "commit", "--message", "Write the same file");
          const head = git(world.workspaceRoot, "rev-parse", "main");
          yield* boards.mergeAnyway(held, owner);
          yield* passes;
          const conflicted = yield* getItem(held.itemId);
          assert.strictEqual(conflicted.status, "working");
          // The approval outlasts the conflict fix.
          assert.ok(conflicted.releaseApprovedAt);
          assert.strictEqual(git(world.workspaceRoot, "rev-parse", "main"), head);
        }),
      ),
    ),
  );

  it.effect("keeps the hold when Merge anyway cannot be saved", () =>
    heldMerges("manual", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const sql = yield* SqlClient.SqlClient;
          const held = yield* heldBehind(world);
          const before = yield* getItem(held.itemId);
          // The note is the last thing that is saved.
          yield* sql`CREATE TEMP TRIGGER deny_notes BEFORE INSERT ON vibe_item_notes
            BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`;
          yield* Effect.flip(boards.mergeAnyway(held, owner));
          yield* sql`DROP TRIGGER deny_notes`;
          assert.deepStrictEqual(yield* getItem(held.itemId), before);
          yield* passes;
          const still = yield* assertHeld(world, held.itemId);
          assert.isFalse(still.mergeAfter?.mergeWhenMet);
          assert.isNull(still.releaseApprovedAt);
        }),
      ),
    ),
  );

  it.effect("never merges on a hold that changed, and simply merges when it ended", () =>
    heldMerges("manual", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const held = yield* heldBehind(world);
          yield* TestClock.adjust(Duration.minutes(1));
          const changed = yield* boards.setMergeAfter(
            { itemId: held.itemId, condition: { kind: "release" }, reason: "launch day" },
            chat,
          );
          assert.include(
            yield* refusalOf(boards.mergeAnyway(held, owner)),
            "nothing was merged. It now says: Merge held until released: launch day.",
          );
          assert.deepStrictEqual(
            (yield* assertHeld(world, held.itemId)).mergeAfter,
            changed.mergeAfter,
          );

          // Lifted, it waits for approval as ever: only Merge anyway gives that.
          const lifted = yield* boards.liftMergeAfter(held.itemId, owner);
          assert.strictEqual(lifted.status, "ready-to-release");
          yield* passes;
          const plain = yield* getItem(held.itemId);
          assert.strictEqual(plain.status, "ready-to-release");
          assert.isNull(plain.releaseApprovedAt);
          assert.isNull(plain.mergeAfter ?? null);

          yield* boards.mergeAnyway(held, owner);
          yield* passes;
          assert.strictEqual((yield* getItem(held.itemId)).status, "done");
          assert.isTrue(landedOnMain(world, held.itemId));
        }),
      ),
    ),
  );

  it.effect("keeps the approval of Merge anyway on a paused board across a restart", () =>
    heldMerges("manual", (world, boot) =>
      Effect.gen(function* () {
        const itemId = yield* boot(
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const held = yield* heldBehind(world);
            yield* boards.updateBoard({ projectId, status: "paused" });
            const approved = yield* boards.mergeAnyway(held, chat);
            assert.strictEqual(approved.status, "ready-to-release");
            assert.ok(approved.mergeAfter?.metAt);
            assert.include(
              (yield* notesOf(held.itemId)).join("\n"),
              'Merge approved by the chat "Plan the spring release", without waiting.',
            );
            return held.itemId;
          }),
        );
        yield* boot(
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            yield* passes;
            assert.isFalse(landedOnMain(world, itemId));
            yield* boards.updateBoard({ projectId, status: "running" });
            yield* passes;
            assert.strictEqual((yield* getItem(itemId)).status, "done");
          }),
        );
      }),
    ),
  );

  it.effect("offers Merge anyway only for a ticket that has nothing left but its merge", () =>
    heldMerges("manual", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const store = yield* VibeStore;
          const building = yield* startItem(world, "Building work");
          const other = yield* startItem(world, "Other work");
          const queued = yield* queue("Queued work");
          for (const { itemId } of [building, queued]) {
            const { mergeAfter } = yield* boards.setMergeAfter(
              { itemId, condition: { kind: "release" } },
              owner,
            );
            assert.include(
              yield* refusalOf(
                boards.mergeAnyway({ itemId, expectedSetAt: mergeAfter!.setAt }, owner),
              ),
              "nothing left but its merge",
            );
            assert.deepStrictEqual((yield* getItem(itemId)).mergeAfter, mergeAfter);
          }
          const running = yield* getItem(other.itemId);
          yield* store.saveItem({
            ...running,
            status: "needs-you",
            attention: { kind: "turn-failed", message: "It stopped.", at: running.updatedAt },
          });
          assert.include(
            yield* refusalOf(
              boards.mergeAnyway({ itemId: other.itemId, expectedSetAt: running.updatedAt }, owner),
            ),
            "nothing left but its merge",
          );
        }),
      ),
    ),
  );

  it.effect("asks the owner when a merge cannot start for 30 minutes after its hold ended", () =>
    heldMerges("manual", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const store = yield* VibeStore;
          const sql = yield* SqlClient.SqlClient;
          const held = yield* heldBehind(world);
          yield* sql`CREATE TEMP TRIGGER deny_releases BEFORE INSERT ON vibe_releases
            BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`;
          yield* boards.mergeAnyway(held, owner);
          const waited = Effect.fn("test.waited")(function* (millis: number) {
            yield* TestClock.adjust(Duration.millis(millis));
            yield* boards.reconcileMergeWaits(projectId);
            return yield* getItem(held.itemId);
          });
          assert.strictEqual(
            (yield* waited(VIBE_MERGE_STALL_MS - 60_000)).status,
            "ready-to-release",
          );
          // A pause is an ordinary wait, so the time before it no longer counts.
          yield* boards.updateBoard({ projectId, status: "paused" });
          yield* waited(VIBE_MERGE_STALL_MS);
          yield* boards.updateBoard({ projectId, status: "running" });
          yield* waited(0);
          assert.strictEqual(
            (yield* waited(VIBE_MERGE_STALL_MS - 60_000)).status,
            "ready-to-release",
          );

          const stopped = yield* waited(60_000);
          assert.strictEqual(stopped.status, "needs-you");
          assert.strictEqual(stopped.attention?.kind, "merge-blocked");
          assert.match(
            stopped.attention?.message ?? "",
            /^The merge hold ended, but the merge could not start for 30 minutes: .+\. Nothing landed\. Retry merge, or delete the item\.$/u,
          );
          assert.include(
            (yield* notesOf(held.itemId)).join("\n"),
            "Needs you: The merge hold ended",
          );
          assert.isFalse(landedOnMain(world, held.itemId));
          // Later passes leave it with the owner.
          assert.deepStrictEqual((yield* waited(60_000)).attention, stopped.attention);

          // The approval came with the hold, so Retry merge needs nothing else.
          yield* sql`DROP TRIGGER deny_releases`;
          const retried = yield* boards.retryItem(held.itemId, "front");
          assert.strictEqual(retried.status, "merging");
          yield* passes;
          assert.strictEqual((yield* getItem(held.itemId)).status, "done");
          assert.lengthOf(yield* store.listRecentAndActiveReleases(projectId, 5), 1);
        }),
      ),
    ),
  );

  it.effect("retries or lifts a merge that could not start without approving it", () =>
    heldMerges("manual", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const store = yield* VibeStore;
          for (const end of [
            (itemId: VibeItemId) => boards.retryItem(itemId, "front"),
            (itemId: VibeItemId) => boards.liftMergeAfter(itemId, owner),
          ]) {
            const { itemId } = yield* stagedItem(world, "Announce the sale");
            yield* boards.setMergeAfter({ itemId, condition: { kind: "release" } }, owner);
            const item = yield* getItem(itemId);
            const at = item.updatedAt;
            yield* store.saveItem({
              ...item,
              status: "needs-you",
              attention: { kind: "merge-blocked", message: "It could not start.", at },
            });
            yield* store.setMergeAfter(itemId, { ...item.mergeAfter!, metAt: at, brokenAt: at });
            yield* passes;
            assert.strictEqual((yield* getItem(itemId)).status, "needs-you");
            const ended = yield* end(itemId);
            assert.strictEqual(ended.status, "ready-to-release");
            assert.isNull(ended.attention);
            assert.isNull(ended.mergeAfter ?? null);
            assert.isNull((yield* getItem(itemId)).releaseApprovedAt);
          }
        }),
      ),
    ),
  );

  it.effect("names the stopped priority ticket a merge waits for once its hold is over", () =>
    heldMerges("manual", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const store = yield* VibeStore;
          const held = yield* heldBehind(world);
          const priority = yield* startItem(world, "Repair the build");
          const running = yield* getItem(priority.itemId);
          yield* store.saveItem({
            ...running,
            mergePriority: true,
            status: "needs-you",
            attention: { kind: "turn-failed", message: "It stopped.", at: running.updatedAt },
          });
          const waiting = yield* boards.mergeAnyway(held, owner);
          assert.strictEqual(waiting.status, "ready-to-release");
          yield* TestClock.adjust(Duration.hours(2));
          yield* passes;
          assert.strictEqual((yield* getItem(held.itemId)).status, "ready-to-release");
          const wait = Effect.gen(function* () {
            const { board, items } = yield* boards.snapshot(projectId);
            const stuck = findVibeStuckWaits({
              items,
              boardStatus: board.status,
              autoDequeue: true,
              nowMs: yield* Clock.currentTimeMillis,
            }).get(held.itemId);
            const item = items.find((entry) => entry.itemId === held.itemId);
            assert.ok(stuck && item);
            return [describeVibeStuckWait(item, stuck), ticketWaitsFor(item, stuck)];
          });
          const named = "Waiting to merge, held up by Repair the build, which needs you.";
          assert.deepStrictEqual(yield* wait, [named, named]);
          yield* boards.updateBoard({ projectId, status: "paused" });
          assert.deepStrictEqual(yield* wait, [
            "Ready to merge, but the board is paused.",
            "Merges when the board runs: needs the new field.",
          ]);
        }),
      ),
    ),
  );

  it.effect("holds one ticket of a shared release without keeping the others", () =>
    heldMerges("manual", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const store = yield* VibeStore;
          const one = yield* stagedItem(world, "Raise the prices");
          const two = yield* stagedItem(world, "Tidy the footer");
          const { releaseId } = yield* boards.shipRelease({ projectId });
          yield* boards.setMergeAfter(
            { itemId: one.itemId, condition: { kind: "items", itemIds: [two.itemId] } },
            owner,
          );
          yield* passes;
          const shared = Option.getOrThrow(yield* store.getRelease(releaseId));
          assert.strictEqual(shared.status, "shipped");
          assert.strictEqual((yield* getItem(two.itemId)).status, "done");
          // The ticket it waited for landed, so it followed in a release of its own.
          const followed = yield* getItem(one.itemId);
          assert.strictEqual(followed.status, "done");
          const own = (yield* store.listRecentAndActiveReleases(projectId, 5)).find(
            (release) => release.releaseId !== releaseId,
          );
          assert.deepStrictEqual(own?.itemIds, [one.itemId]);
          assert.strictEqual(own?.status, "shipped");
        }),
      ),
    ),
  );

  it.effect("lets a landing under way finish when the merge is held at that moment", () =>
    heldMerges("manual", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const item = yield* stagedItem(world, "Add a sidebar");
          yield* boards.shipRelease({ projectId });
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          let checkedStatus = false;
          let paused = false;
          world.onGitExecute = ({ cwd, args }) => {
            if (
              args[0] === "status" &&
              NodePath.resolve(cwd) === NodePath.resolve(item.worktreePath!)
            )
              checkedStatus = true;
            return !paused &&
              checkedStatus &&
              args[0] === "merge-base" &&
              args[1] === "--is-ancestor"
              ? Effect.gen(function* () {
                  paused = true;
                  yield* Deferred.succeed(entered, undefined);
                  yield* Deferred.await(release);
                })
              : Effect.void;
          };
          const pass = yield* Effect.forkChild(scheduler.drain);
          yield* Deferred.await(entered);
          yield* boards.setMergeAfter(
            { itemId: item.itemId, condition: { kind: "release" } },
            owner,
          );
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(pass);
          world.onGitExecute = undefined;
          const done = yield* getItem(item.itemId);
          assert.strictEqual(done.status, "done");
          assert.isNull(done.mergeAfter ?? null);
          assert.isTrue(landedOnMain(world, item.itemId));
          assert.include((yield* notesOf(item.itemId)).join("\n"), "before the hold took effect");
        }),
      ),
    ),
  );

  it.effect("a held merge-priority ticket lets others start and merge", () =>
    heldMerges("auto", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const store = yield* VibeStore;
          const priority = yield* startItem(world, "Repair the build");
          yield* store.saveItem({ ...(yield* getItem(priority.itemId)), mergePriority: true });
          const queued = yield* queue("Tidy the footer");
          yield* passes;
          assert.strictEqual((yield* getItem(queued.itemId)).status, "queued");
          yield* boards.setMergeAfter(
            { itemId: priority.itemId, condition: { kind: "items", itemIds: [queued.itemId] } },
            owner,
          );
          yield* passes;
          assert.strictEqual((yield* getItem(queued.itemId)).status, "working");
          yield* passReview(world, priority.itemId);
          yield* assertHeld(world, priority.itemId);
          yield* passReview(world, queued.itemId);
          yield* passes;
          assert.strictEqual((yield* getItem(queued.itemId)).status, "done");
          assert.strictEqual((yield* getItem(priority.itemId)).status, "done");
        }),
      ),
    ),
  );

  it.effect("refuses holds that could never end or would freeze the board", () =>
    heldMerges("manual", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const store = yield* VibeStore;
          const a = yield* queue("First");
          const b = yield* queue("Second");
          const c = yield* queue("Third");
          const after = (itemId: VibeItemId, ...itemIds: Array<VibeItemId>) =>
            boards.setMergeAfter({ itemId, condition: { kind: "items", itemIds } }, owner);
          const refusal = (attempt: ReturnType<typeof after>) =>
            Effect.map(Effect.flip(attempt), (error) => ("detail" in error ? error.detail : ""));
          assert.include(yield* refusal(after(a.itemId, a.itemId)), "after itself");
          assert.include(yield* refusal(after(a.itemId, VibeItemId.make("missing"))), "not found");
          yield* after(a.itemId, b.itemId);
          assert.include(yield* refusal(after(b.itemId, a.itemId)), "cycle");
          yield* after(b.itemId, c.itemId);
          assert.include(yield* refusal(after(c.itemId, a.itemId)), "cycle");
          assert.isNull((yield* getItem(c.itemId)).mergeAfter ?? null);

          yield* store.saveItem({
            ...(yield* getItem(c.itemId)),
            mergePriority: true,
            deployRecovery: {
              releaseId: VibeReleaseId.make("release-v1.0.0"),
              targetBranch: "main",
              deployThreadId: null,
              failedAt: "2026-06-01T11:00:00.000Z",
              reason: "The build broke.",
              manual: false,
            },
          });
          assert.include(
            yield* refusal(
              boards.setMergeAfter({ itemId: c.itemId, condition: { kind: "release" } }, owner),
            ),
            "repairs a failed deploy",
          );
        }),
      ),
    ),
  );

  it.effect("saving an older copy of a ticket keeps its hold", () =>
    heldMerges("manual", (_world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const store = yield* VibeStore;
          const { itemId } = yield* queue("Announce the sale");
          const stale = yield* getItem(itemId);
          yield* boards.setMergeAfter({ itemId, condition: { kind: "release" } }, owner);
          yield* store.saveItem({ ...stale, title: "Announce the big sale" });
          assert.strictEqual((yield* getItem(itemId)).mergeAfter?.condition.kind, "release");
        }),
      ),
    ),
  );

  // ---- Tickets that merge together ----

  /** Staged for its group: calm, no agent slot, nothing landed, and not counted for approval. */
  const assertWaitsForGroup = Effect.fn("test.assertWaitsForGroup")(function* (
    world: World,
    itemId: VibeItemId,
  ) {
    const boards = yield* VibeBoards;
    const waiting = yield* getItem(itemId);
    assert.strictEqual(waiting.status, "ready-to-release");
    assert.isNull(waiting.attention);
    assert.notInclude(yield* slotHolderIds, itemId);
    assert.isFalse(landedOnMain(world, itemId));
    const shown = (yield* boards.snapshot(projectId)).items.find((item) => item.itemId === itemId);
    assert.ok(
      shown?.mergeGroup?.members.some((member) => member.itemId === itemId && member.ready),
    );
    const counts = (yield* boards.overview).boards.find(
      (board) => board.projectId === projectId,
    )?.counts;
    assert.strictEqual(counts?.needsYou, 0);
    assert.strictEqual(counts?.readyToRelease ?? 0, 0);
    return waiting;
  });

  /** Two tickets that merge together, both being built. The first one is the older. */
  const groupedPair = Effect.fn("test.groupedPair")(function* (world: World) {
    const boards = yield* VibeBoards;
    const first = yield* startItem(world, "Add shared schema");
    yield* TestClock.adjust(Duration.seconds(1));
    const second = yield* startItem(world, "Show the new field");
    const grouped = yield* boards.setMergeGroup(
      { itemId: first.itemId, itemIds: [second.itemId], reason: "only good together" },
      owner,
    );
    assert.strictEqual(grouped.status, "working");
    assert.deepStrictEqual(
      grouped.mergeGroup?.members.map(({ title, ready }) => ({ title, ready })),
      [
        { title: "Add shared schema", ready: false },
        { title: "Show the new field", ready: false },
      ],
    );
    return { first: first.itemId, second: second.itemId };
  });

  /** Both tickets passed and their group's release check is running. */
  const checkedPair = Effect.fn("test.checkedPair")(function* (world: World) {
    const boards = yield* VibeBoards;
    yield* boards.updateBoard({ projectId, autoReleaseReview: true });
    const ids = yield* groupedPair(world);
    yield* passReview(world, ids.first);
    yield* passReview(world, ids.second);
    yield* passes;
    return { ...ids, lead: yield* auditedLead(ids.first) };
  });

  const auditedLead = Effect.fn("test.auditedLead")(function* (itemId: VibeItemId) {
    const lead = yield* getItem(itemId);
    assert.strictEqual(lead.status, "merging");
    assert.ok(lead.releaseThreadId);
    return { ...lead, releaseThreadId: lead.releaseThreadId };
  });

  const writePage = (itemId: VibeItemId, text: string) =>
    Effect.map(getItem(itemId), ({ worktreePath }) => {
      NodeFS.writeFileSync(NodePath.join(worktreePath!, "page.txt"), text);
    });

  /** Both passed but conflict, so the second one's Builder is told to merge `theirs` in. */
  const conflictedPair = Effect.fn("test.conflictedPair")(function* (world: World) {
    const before = mainHead(world);
    const ids = yield* groupedPair(world);
    yield* writePage(ids.first, "one\n");
    yield* writePage(ids.second, "two\n");
    yield* passReview(world, ids.first);
    yield* passReview(world, ids.second);
    yield* passes;
    assert.strictEqual(mainHead(world), before);
    assert.strictEqual((yield* getItem(ids.second)).status, "working");
    const { worktreePath } = yield* getItem(ids.first);
    return { ...ids, theirs: git(worktreePath!, "rev-parse", "HEAD") };
  });

  /** The second ticket's Builder merges the first one's commit into its branch, as it was told. */
  const fitSecond = Effect.fn("test.fitSecond")(function* (ids: {
    readonly second: VibeItemId;
    readonly theirs: string;
  }) {
    const { worktreePath } = yield* getItem(ids.second);
    assert.notStrictEqual(runGit(worktreePath!, ["merge", ids.theirs]).exitCode, 0);
    yield* writePage(ids.second, "one and two\n");
    git(worktreePath!, "add", "page.txt");
    git(worktreePath!, "commit", "--no-edit", "-m", "Fit the page");
  });

  /** Passed, but calmly waiting because its branch contains the first ticket's work. */
  const assertWaitsForFirst = Effect.fn("test.assertWaitsForFirst")(function* (
    world: World,
    ids: { readonly first: VibeItemId; readonly second: VibeItemId },
    before: string,
  ) {
    yield* passes;
    const second = yield* getItem(ids.second);
    assert.strictEqual(second.status, "ready-to-release");
    assert.deepStrictEqual(second.mergeAfter?.condition, {
      kind: "items",
      targets: [{ itemId: ids.first, title: "Add shared schema", state: "waiting" }],
    });
    assert.strictEqual(second.mergeAfter?.reason, "its branch already contains that work");
    assert.include(
      (yield* notesOf(ids.second)).join("\n"),
      'Its branch contains the work of "Add shared schema"',
    );
    assert.strictEqual(mainHead(world), before);
  });

  const releaseChecks = (world: World) =>
    turnStarts(world).filter((turn) =>
      turn.message.text.includes("You are the final Release Agent"),
    );

  const mainHead = (world: World) => git(world.workspaceRoot, "rev-parse", "main");

  const candidateOf = Effect.flatMap(VibeStore, (store) =>
    Effect.map(store.listMergeGroups(projectId), (groups) => groups[0]?.candidate ?? null),
  );

  const approveRelease = (threadId: ThreadId, releaseVersion?: string) =>
    Effect.flatMap(VibeBoards, (boards) =>
      boards.submitReleaseDecision({
        threadId,
        verdict: "approve",
        summary: "Checked the combined result.",
        ...(releaseVersion ? { releaseVersion } : {}),
      }),
    );

  /** Both landed with one move of the target branch, under one release. */
  const assertLandedTogether = Effect.fn("test.assertLandedTogether")(function* (
    world: World,
    ids: { readonly first: VibeItemId; readonly second: VibeItemId },
  ) {
    const store = yield* VibeStore;
    const first = yield* getItem(ids.first);
    const second = yield* getItem(ids.second);
    assert.strictEqual(first.status, "done");
    assert.strictEqual(second.status, "done");
    assert.strictEqual(first.mergedCommit, mainHead(world));
    assert.strictEqual(second.mergedCommit, first.mergedCommit);
    assert.strictEqual(second.releaseVersion, first.releaseVersion);
    assert.isTrue(landedOnMain(world, ids.first));
    assert.isTrue(landedOnMain(world, ids.second));
    const shipped = (yield* store.listRecentAndActiveReleases(projectId, 10)).filter(
      (release) => release.status === "shipped",
    );
    assert.lengthOf(shipped, 1);
    assert.sameMembers([...shipped[0]!.itemIds], [ids.first, ids.second]);
    assert.deepStrictEqual([...(shipped[0]!.landedCommits ?? [])], [mainHead(world)]);
    assert.lengthOf(yield* store.listMergeGroups(projectId), 0);
    assert.isTrue(first.mergeGroupId == null && second.mergeGroupId == null);
  });

  it.effect(
    "merge group: waits for the other ticket across a restart, then one check and one move land both",
    () =>
      heldMerges("auto", (world, boot) =>
        Effect.gen(function* () {
          const ids = yield* boot(
            Effect.gen(function* () {
              const boards = yield* VibeBoards;
              yield* boards.updateBoard({ projectId, autoReleaseReview: true });
              const pair = yield* groupedPair(world);
              yield* passReview(world, pair.second);
              yield* passes;
              yield* assertWaitsForGroup(world, pair.second);
              assert.include(
                (yield* notesOf(pair.second)).join("\n"),
                'Merges together with "Add shared schema"',
              );
              return pair;
            }),
          );
          const before = mainHead(world);
          yield* boot(
            Effect.gen(function* () {
              yield* passes;
              const waited = yield* assertWaitsForGroup(world, ids.second);
              assert.strictEqual(mainHead(world), before);
              yield* passReview(world, ids.first);
              yield* passes;

              const lead = yield* auditedLead(ids.first);
              yield* Effect.map(getItem(ids.second), ({ status }) =>
                assert.strictEqual(status, "ready-to-release"),
              );
              assert.deepStrictEqual([...(yield* slotHolderIds)], [ids.first]);
              assert.strictEqual(mainHead(world), before);
              const [check, ...more] = releaseChecks(world);
              assert.lengthOf(more, 0);
              assert.include(check!.message.text, "MERGE GROUP");
              assert.include(check!.message.text, ids.second);
              // The check reads one checkout with both tickets in it, away from their worktrees.
              const candidate = yield* candidateOf;
              assert.ok(candidate);
              assert.include(check!.message.text, candidate.checkout);
              for (const itemId of [ids.first, ids.second]) {
                assert.isTrue(
                  NodeFS.existsSync(NodePath.join(candidate.checkout, `${itemId}.txt`)),
                );
              }
              assert.isFalse(
                NodeFS.existsSync(NodePath.join(lead.worktreePath!, `${ids.second}.txt`)),
              );

              yield* approveRelease(lead.releaseThreadId, "v2.0.0");
              yield* passes;
              yield* assertLandedTogether(world, ids);
              assert.strictEqual((yield* getItem(ids.second)).releaseVersion, "v2.0.0");
              assert.strictEqual((yield* getItem(ids.second)).reviewRound, waited.reviewRound);
              assert.lengthOf(releaseChecks(world), 1);
              assert.isFalse(NodeFS.existsSync(candidate.checkout));
              // The target branch moved once, from what it was to the combined commit.
              const moves = git(world.workspaceRoot, "reflog", "show", "--format=%H", "main");
              assert.deepStrictEqual(moves.split("\n").slice(0, 2), [mainHead(world), before]);
              assert.notInclude(
                git(world.workspaceRoot, "log", "--format=%B", `${before}..main`),
                "Show the new field",
              );
            }),
          );
        }),
      ),
  );

  it.effect("merge group: waits calmly for room another checkout was promised", () => {
    const other = openSpaceClaim();
    return heldMerges("auto", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          yield* boards.updateBoard({ projectId, autoReleaseReview: true });
          const drive = yield* Effect.promise(() => driveOf(world.workspaceRoot));
          const promised = () => listSpacePromises(drive)();
          const ids = yield* groupedPair(world);
          yield* passReview(world, ids.first);
          const review = yield* handInAndOpenReview(world, ids.second);
          other.take(drive, 2 ** 52);
          yield* gradeAndSettle(world, review, passingGrades);
          for (let poll = 0; poll < 3; poll += 1) {
            yield* passes;
            yield* TestClock.adjust("1 minute");
            const lead = yield* getItem(ids.first);
            assert.strictEqual(lead.status, "merging");
            assert.isNull(lead.attention);
          }
          assert.isNull(yield* candidateOf);
          const notes = (yield* notesOf(ids.first)).join("\n");
          assert.include(notes, "Still merging: another checkout that is still being created");
          assert.notInclude(notes, "Needs you");

          other.release();
          const during: number[] = [];
          const run = boards.git.run;
          vi.spyOn(boards.git, "run").mockImplementation((cwd, args, options) => {
            if (args[0] === "worktree" && args[1] === "add") during.push(promised());
            return run(cwd, args, options);
          });
          yield* passes;
          yield* scheduler.drain;
          yield* auditedLead(ids.first);
          assert.isNotNull(yield* candidateOf);
          assert.lengthOf(during, 1);
          assert.isAbove(during[0]!, 256 * 1024 ** 2);
          assert.strictEqual(promised(), 0);
        }),
      ),
    ).pipe(Effect.ensuring(Effect.sync(other.release)));
  });

  for (const here of [4, 5.1])
    it.effect(
      `merge group: waits for room promised on the backup drive while ${here} GiB is free here`,
      () => {
        const GIB = 1024 ** 3;
        const other = openSpaceClaim();
        return heldMerges(
          "auto",
          (world, boot, backupWorktreesDir) => {
            const free = { here: 100 * GIB, backup: 100 * GIB };
            const { drive, restore } = fakeBackupDrive(backupWorktreesDir, free);
            return boot(
              Effect.gen(function* () {
                const boards = yield* VibeBoards;
                yield* boards.updateBoard({ projectId, autoReleaseReview: true });
                const ids = yield* groupedPair(world);
                yield* passReview(world, ids.first);
                const review = yield* handInAndOpenReview(world, ids.second);
                free.here = here * GIB;
                other.take(drive, 98 * GIB);
                yield* gradeAndSettle(world, review, passingGrades);
                for (let poll = 0; poll < 3; poll += 1) {
                  yield* passes;
                  yield* TestClock.adjust("1 minute");
                  const lead = yield* getItem(ids.first);
                  assert.strictEqual(lead.status, "merging");
                  assert.isNull(lead.attention);
                }
                assert.isNull(yield* candidateOf);

                other.release();
                yield* passes;
                yield* auditedLead(ids.first);
                const candidate = yield* candidateOf;
                assert.isTrue(candidate?.checkout.startsWith(backupWorktreesDir));
              }),
            ).pipe(Effect.ensuring(restore));
          },
          { backup: true },
        ).pipe(Effect.ensuring(Effect.sync(other.release)));
      },
    );

  it.effect("merge group: a failed check sends the ticket at fault back and lands nothing", () =>
    heldMerges("auto", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const before = mainHead(world);
          const { first, second, lead } = yield* checkedPair(world);
          const unknown = yield* refusalOf(
            boards.submitReleaseDecision({
              threadId: lead.releaseThreadId,
              verdict: "request_changes",
              summary: "The page reads the wrong field.",
              itemId: VibeItemId.make("missing"),
            }),
          );
          assert.include(unknown, second);
          yield* boards.submitReleaseDecision({
            threadId: lead.releaseThreadId,
            verdict: "request_changes",
            summary: "The page reads the wrong field.",
            issues: "Read `label` instead of `name`.",
            itemId: second,
          });
          yield* passes;
          assert.strictEqual(mainHead(world), before);
          const fixing = yield* getItem(second);
          assert.strictEqual(fixing.status, "working");
          assert.include(fixing.mergeResolution?.detail ?? "", "Read `label`");
          assert.include(fixing.mergeResolution?.detail ?? "", "Add shared schema");
          // It may merge the other one's commit for the fix, so that is remembered.
          assert.deepStrictEqual(
            fixing.mergedWork?.map(({ itemId, state }) => ({ itemId, state })),
            [{ itemId: first, state: "offered" }],
          );
          // The other ticket keeps its passed review and gives its slot back.
          const waiting = yield* assertWaitsForGroup(world, first);
          assert.strictEqual(waiting.reviewRound, lead.reviewRound);
          assert.strictEqual(
            waiting.reviewInvalidatedThroughRound,
            lead.reviewInvalidatedThroughRound,
          );
          assert.isNull(waiting.releaseThreadId);
          assert.isNull(yield* candidateOf);

          NodeFS.writeFileSync(NodePath.join(fixing.worktreePath!, "fix.txt"), "label\n");
          yield* passReview(world, second);
          yield* passes;
          const again = yield* auditedLead(second);
          yield* approveRelease(again.releaseThreadId);
          yield* passes;
          yield* assertLandedTogether(world, { first, second });
          assert.strictEqual((yield* getItem(first)).reviewRound, waiting.reviewRound);
        }),
      ),
    ),
  );

  it.effect(
    "merge group: a failed check nobody can place asks the owner and keeps both reviews",
    () =>
      heldMerges("auto", (world, boot) =>
        boot(
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const before = mainHead(world);
            const { first, second, lead } = yield* checkedPair(world);
            yield* boards.submitReleaseDecision({
              threadId: lead.releaseThreadId,
              verdict: "request_changes",
              summary: "The combined page does not load.",
            });
            yield* passes;
            assert.strictEqual(mainHead(world), before);
            const stopped = yield* getItem(first);
            assert.strictEqual(stopped.status, "needs-you");
            assert.include(stopped.attention?.message ?? "", "The combined page does not load.");
            assert.include(stopped.attention?.message ?? "", '"Show the new field"');
            assert.strictEqual((yield* getItem(second)).status, "ready-to-release");

            yield* boards.retryItem(first, "front");
            yield* passes;
            const again = yield* auditedLead(first);
            assert.strictEqual(again.reviewRound, lead.reviewRound);
            yield* approveRelease(again.releaseThreadId);
            yield* passes;
            yield* assertLandedTogether(world, { first, second });
          }),
        ),
      ),
  );

  it.effect(
    "merge group: a conflict between two tickets lands neither and goes to the later one",
    () =>
      heldMerges("auto", (world, boot) =>
        boot(
          Effect.gen(function* () {
            const ids = yield* conflictedPair(world);
            yield* assertWaitsForGroup(world, ids.first);
            const detail = (yield* getItem(ids.second)).mergeResolution?.detail ?? "";
            assert.include(detail, ids.theirs);
            assert.include(detail, "page.txt");

            // The Builder takes the other ticket's commit in, and the group lands.
            yield* fitSecond(ids);
            yield* passReview(world, ids.second);
            yield* passes;
            yield* assertLandedTogether(world, ids);
            assert.strictEqual(git(world.workspaceRoot, "show", "main:page.txt"), "one and two");
          }),
        ),
      ),
  );

  it.effect("merge group: a ticket taken out with another one's work waits for that one", () =>
    heldMerges("auto", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const before = mainHead(world);
          const ids = yield* conflictedPair(world);
          yield* fitSecond(ids);
          const third = yield* startItem(world, "Add the parser");
          yield* boards.setMergeGroup({ itemId: ids.first, itemIds: [third.itemId] }, owner);
          yield* passReview(world, ids.second);
          yield* assertWaitsForFirst(world, ids, before);
          yield* assertWaitsForGroup(world, ids.first);

          yield* passReview(world, third.itemId);
          yield* passes;
          yield* passes;
          for (const itemId of [ids.first, third.itemId, ids.second]) {
            assert.strictEqual((yield* getItem(itemId)).status, "done");
          }
          assert.strictEqual(git(world.workspaceRoot, "show", "main:page.txt"), "one and two");
        }),
      ),
    ),
  );

  it.effect("merge group: undoing it keeps work apart that the other ticket has built on", () =>
    heldMerges("auto", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const before = mainHead(world);
          const ids = yield* conflictedPair(world);
          yield* fitSecond(ids);
          // The first one is sent back and moves on, so its head is not in the other branch.
          yield* boards.rejectReleaseItem({ itemId: ids.first });
          const { worktreePath } = yield* getItem(ids.first);
          NodeFS.writeFileSync(NodePath.join(worktreePath!, "schema.txt"), "fixed\n");
          git(worktreePath!, "add", "schema.txt");
          git(worktreePath!, "commit", "-m", "Fix the schema");
          yield* boards.clearMergeGroup(ids.first, owner);
          yield* passReview(world, ids.second);
          yield* assertWaitsForFirst(world, ids, before);
          assert.strictEqual((yield* getItem(ids.first)).status, "working");

          // Grouping them again ends that wait without anyone lifting it.
          yield* boards.setMergeGroup({ itemId: ids.second, itemIds: [ids.first] }, owner);
          assert.isNull((yield* getItem(ids.second)).mergeAfter ?? null);
          yield* boards.clearMergeGroup(ids.first, owner);
          yield* assertWaitsForFirst(world, ids, before);

          yield* passReview(world, ids.first);
          yield* passes;
          yield* passes;
          for (const itemId of [ids.first, ids.second]) {
            assert.strictEqual((yield* getItem(itemId)).status, "done");
          }
        }),
      ),
    ),
  );

  it.effect("merge group: work merged in after the group was undone does not land alone", () =>
    heldMerges("auto", (world, boot) =>
      Effect.gen(function* () {
        const before = mainHead(world);
        const ids = yield* boot(
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const pair = yield* conflictedPair(world);
            yield* boards.setMergeAfter(
              { itemId: pair.first, condition: { kind: "release" } },
              owner,
            );
            yield* boards.clearMergeGroup(pair.second, owner);
            assert.isNull((yield* getItem(pair.second)).mergeAfter ?? null);
            return pair;
          }),
        );
        yield* boot(
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            yield* fitSecond(ids);
            yield* passReview(world, ids.second);
            yield* assertWaitsForFirst(world, ids, before);

            // The owner has read why it waits, so ending the wait is their decision.
            yield* boards.liftMergeAfter(ids.second, owner);
            yield* passes;
            assert.strictEqual((yield* getItem(ids.second)).status, "done");
            assert.strictEqual((yield* getItem(ids.first)).status, "ready-to-release");
          }),
        );
      }),
    ),
  );

  it.effect("merge group: says when a branch still contains a deleted ticket's work", () =>
    heldMerges("auto", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const before = mainHead(world);
          const ids = yield* conflictedPair(world);
          yield* fitSecond(ids);
          yield* boards.deleteItem(ids.first);
          yield* passReview(world, ids.second);
          yield* passes;
          const asked = yield* getItem(ids.second);
          assert.strictEqual(asked.status, "needs-you");
          assert.strictEqual(
            asked.attention?.message,
            'This ticket was to merge together with "Add shared schema", but that ticket was deleted or given up. Nothing landed. This ticket\'s branch took in the work of "Add shared schema", so Retry merge lands that work too. To leave it out, ask the Builder to take it out first, set a new hold, or delete the item.',
          );
          assert.strictEqual(mainHead(world), before);
          yield* boards.retryItem(ids.second, "front");
          yield* passes;
          assert.strictEqual((yield* getItem(ids.second)).status, "done");
        }),
      ),
    ),
  );

  it.effect("merge group: asks the owner about two tickets that contain each other's work", () =>
    heldMerges("auto", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const store = yield* VibeStore;
          const before = mainHead(world);
          const ids = yield* conflictedPair(world);
          yield* fitSecond(ids);
          const { worktreePath, branch } = yield* getItem(ids.second);
          const commit = git(worktreePath!, "rev-parse", "HEAD");
          const first = yield* getItem(ids.first);
          yield* store.setMergedWork(ids.first, [
            { itemId: ids.second, title: "Show the new field", commit, state: "offered" },
          ]);
          yield* boards.rejectReleaseItem({ itemId: ids.first });
          git(first.worktreePath!, "merge", branch!);
          yield* boards.clearMergeGroup(ids.first, owner);
          yield* passes;
          yield* passReview(world, ids.first);
          yield* passReview(world, ids.second);
          yield* passes;
          const asked = yield* getItem(ids.first);
          assert.strictEqual(asked.status, "needs-you");
          assert.include(asked.attention?.message ?? "", "contain each other's work");
          assert.strictEqual((yield* getItem(ids.second)).status, "ready-to-release");
          assert.strictEqual(mainHead(world), before);
          yield* boards.retryItem(ids.first, "front");
          yield* passes;
          yield* passes;
          for (const itemId of [ids.first, ids.second]) {
            assert.strictEqual((yield* getItem(itemId)).status, "done");
          }
        }),
      ),
    ),
  );

  it.effect("merge group: a conflict with the target branch goes to the ticket that has it", () =>
    heldMerges("auto", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const ids = yield* groupedPair(world);
          const { worktreePath } = yield* getItem(ids.second);
          NodeFS.writeFileSync(NodePath.join(worktreePath!, "page.txt"), "ticket\n");
          yield* passReview(world, ids.second);
          NodeFS.writeFileSync(NodePath.join(world.workspaceRoot, "page.txt"), "target\n");
          git(world.workspaceRoot, "add", "page.txt");
          git(world.workspaceRoot, "commit", "-m", "Change the page");
          const before = mainHead(world);
          yield* passReview(world, ids.first);
          yield* passes;
          assert.strictEqual(mainHead(world), before);
          const resolving = yield* getItem(ids.second);
          assert.strictEqual(resolving.status, "working");
          assert.deepStrictEqual(resolving.mergeResolution?.conflictFiles, ["page.txt"]);
          yield* assertWaitsForGroup(world, ids.first);
        }),
      ),
    ),
  );

  /** Runs passes until Git is about to run a matching command, then ends the app there. */
  const stopAt = Effect.fn("test.stopAt")(function* (
    world: World,
    matches: (input: { readonly cwd: string; readonly args: ReadonlyArray<string> }) => boolean,
  ) {
    const scheduler = yield* VibeScheduler;
    const reached = yield* Deferred.make<void>();
    let stopped = false;
    world.onGitExecute = (input) =>
      !stopped && matches(input)
        ? Effect.suspend(() => {
            stopped = true;
            return Effect.andThen(Deferred.succeed(reached, undefined), Effect.never);
          })
        : Effect.void;
    const pass = yield* Effect.forkChild(scheduler.drain);
    yield* Deferred.await(reached);
    yield* Fiber.interrupt(pass);
    world.onGitExecute = undefined;
  });

  it.effect("merge group: a restart after the branch moved records every ticket as landed", () =>
    heldMerges("auto", (world, boot) =>
      Effect.gen(function* () {
        const before = mainHead(world);
        const ids = yield* boot(
          Effect.gen(function* () {
            const pair = yield* checkedPair(world);
            yield* approveRelease(pair.lead.releaseThreadId);
            // What landed is read right after the branch has moved.
            yield* stopAt(
              world,
              ({ args }) =>
                args[0] === "diff" && args.includes("--name-only") && args.includes(before),
            );
            assert.notStrictEqual(mainHead(world), before);
            assert.notStrictEqual((yield* getItem(pair.first)).status, "done");
            assert.notStrictEqual((yield* getItem(pair.second)).status, "done");
            return { first: pair.first, second: pair.second };
          }),
        );
        const landed = mainHead(world);
        yield* boot(
          Effect.gen(function* () {
            yield* passes;
            yield* assertLandedTogether(world, ids);
            assert.strictEqual(mainHead(world), landed);
          }),
        );
      }),
    ),
  );

  it.effect(
    "merge group: a restart before the branch moved lands nothing, says so, and goes on",
    () =>
      heldMerges("auto", (world, boot) =>
        Effect.gen(function* () {
          const before = mainHead(world);
          const ids = yield* boot(
            Effect.gen(function* () {
              const boards = yield* VibeBoards;
              const pair = yield* checkedPair(world);
              yield* approveRelease(pair.lead.releaseThreadId);
              // The trees are compared just before the branch moves.
              yield* stopAt(
                world,
                ({ args }) => args[0] === "rev-parse" && args[1]?.endsWith("^{tree}") === true,
              );
              assert.strictEqual(mainHead(world), before);
              const { candidate } = (yield* (yield* VibeStore).listMergeGroups(projectId))[0]!;
              assert.ok(candidate?.landingAt);
              // Nothing about the group can change until it is known whether it landed.
              for (const attempt of [
                boards.clearMergeGroup(pair.first, owner),
                boards.cancelMerge(pair.first, owner),
                boards.deleteItem(pair.second),
                boards.setMergeAfter(
                  { itemId: pair.second, condition: { kind: "release" } },
                  owner,
                ),
              ]) {
                assert.include(yield* refusalOf(attempt), "landing together");
              }
              return { first: pair.first, second: pair.second };
            }),
          );
          yield* boot(
            Effect.gen(function* () {
              yield* passes;
              assert.include(
                (yield* notesOf(ids.first)).join("\n"),
                "Nothing landed, and it is tried",
              );
              yield* assertLandedTogether(world, ids);
            }),
          );
        }),
      ),
  );

  it.effect("merge group: can be undone when its target branch is gone after a restart", () =>
    heldMerges("auto", (world, boot) =>
      Effect.gen(function* () {
        const ids = yield* boot(
          Effect.gen(function* () {
            const pair = yield* checkedPair(world);
            yield* approveRelease(pair.lead.releaseThreadId);
            yield* stopAt(
              world,
              ({ args }) => args[0] === "rev-parse" && args[1]?.endsWith("^{tree}") === true,
            );
            return { first: pair.first, second: pair.second };
          }),
        );
        git(world.workspaceRoot, "branch", "-m", "main", "trunk");
        yield* boot(
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            yield* passes;
            assert.include((yield* notesOf(ids.first)).join("\n"), "Nothing landed");
            yield* boards.clearMergeGroup(ids.first, owner);
            assert.isTrue((yield* getItem(ids.second)).mergeGroupId == null);
          }),
        );
      }),
    ),
  );

  it.effect("merge group: merges in the latest target when it moves during the check", () =>
    heldMerges("auto", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const { first, second, lead } = yield* checkedPair(world);
          NodeFS.writeFileSync(NodePath.join(world.workspaceRoot, "news.txt"), "news\n");
          git(world.workspaceRoot, "add", "news.txt");
          git(world.workspaceRoot, "commit", "-m", "Add news");
          yield* approveRelease(lead.releaseThreadId);
          yield* passes;
          yield* assertLandedTogether(world, { first, second });
          assert.strictEqual(git(world.workspaceRoot, "show", "main:news.txt"), "news");
        }),
      ),
    ),
  );

  it.effect("merge group: work changed after the check does not land with it", () =>
    heldMerges("auto", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const before = mainHead(world);
          const { first, second, lead } = yield* checkedPair(world);
          const { worktreePath } = yield* getItem(second);
          NodeFS.writeFileSync(NodePath.join(worktreePath!, "late.txt"), "late\n");
          yield* approveRelease(lead.releaseThreadId);
          yield* passes;
          assert.strictEqual(mainHead(world), before);
          assert.strictEqual((yield* getItem(second)).status, "needs-you");
          assert.strictEqual((yield* getItem(first)).status, "ready-to-release");
        }),
      ),
    ),
  );

  it.effect("merge group: ships whole or not at all, and undoing it makes ordinary tickets", () =>
    heldMerges("manual", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const before = mainHead(world);
          const plain = yield* stagedItem(world, "Tidy the footer");
          const first = yield* stagedItem(world, "Add shared schema");
          const second = yield* startItem(world, "Show the new field");
          yield* boards.setMergeGroup({ itemId: first.itemId, itemIds: [second.itemId] }, owner);

          const alone = yield* refusalOf(
            boards.shipRelease({ projectId, itemIds: [first.itemId] }),
          );
          assert.include(alone, '"Show the new field"');
          assert.include(alone, "Ship the whole group, or undo the group first");
          const early = yield* refusalOf(
            boards.shipRelease({ projectId, itemIds: [first.itemId, second.itemId] }),
          );
          assert.include(early, '"Show the new field" is not ready yet');
          const preview = yield* boards.releasePreview(projectId);
          assert.deepStrictEqual(
            preview.stagedItems.map(({ itemId }) => itemId),
            [plain.itemId],
          );
          assert.deepStrictEqual(
            preview.groupedItems?.map(({ itemId }) => itemId),
            [first.itemId],
          );
          // Shipping everything leaves the unfinished group out and says so.
          const shipped = yield* boards.shipRelease({ projectId });
          assert.strictEqual(shipped.shippedCount, 1);
          assert.deepStrictEqual(
            shipped.groupedItems?.map(({ itemId }) => itemId),
            [first.itemId],
          );
          yield* passes;
          assert.strictEqual((yield* getItem(plain.itemId)).status, "done");

          // Being in a group is not an approval.
          yield* passReview(world, second.itemId);
          yield* passes;
          for (const { itemId } of [first, second]) {
            assert.strictEqual((yield* getItem(itemId)).status, "ready-to-release");
            assert.isFalse(landedOnMain(world, itemId));
          }
          assert.strictEqual((yield* boards.overview).boards[0]?.counts.readyToRelease, 2);

          const undone = yield* boards.clearMergeGroup(second.itemId, owner);
          assert.isUndefined(undone.mergeGroup);
          assert.include(
            yield* refusalOf(boards.clearMergeGroup(first.itemId, owner)),
            "does not merge together",
          );
          yield* boards.shipRelease({ projectId, itemIds: [first.itemId] });
          yield* passes;
          assert.strictEqual((yield* getItem(first.itemId)).status, "done");
          assert.strictEqual((yield* getItem(second.itemId)).status, "ready-to-release");
          assert.isFalse(landedOnMain(world, second.itemId));
          assert.notStrictEqual(mainHead(world), before);
        }),
      ),
    ),
  );

  it.effect("merge group: ships together under the version the owner asked for", () =>
    heldMerges("manual", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const first = yield* stagedItem(world, "Add shared schema");
          const second = yield* stagedItem(world, "Show the new field");
          yield* boards.setMergeGroup({ itemId: second.itemId, itemIds: [first.itemId] }, chat);
          const preview = yield* boards.releasePreview(projectId);
          assert.lengthOf(preview.stagedItems, 2);
          assert.lengthOf(preview.stagedItems[0]?.mergeGroup?.members ?? [], 2);
          const shipped = yield* boards.shipRelease({
            projectId,
            itemIds: [first.itemId, second.itemId],
            releaseVersion: "v3.1.0",
          });
          assert.strictEqual(shipped.shippedCount, 2);
          yield* passes;
          yield* assertLandedTogether(world, { first: first.itemId, second: second.itemId });
          assert.strictEqual((yield* getItem(second.itemId)).releaseVersion, "v3.1.0");
        }),
      ),
    ),
  );

  it.effect(
    "merge group: deleting a ticket asks about the others, and Retry goes on without it",
    () =>
      heldMerges("manual", (world, boot) =>
        boot(
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const first = yield* stagedItem(world, "Add shared schema");
            const gone = yield* stagedItem(world, "Show the new field");
            yield* boards.setMergeGroup({ itemId: first.itemId, itemIds: [gone.itemId] }, owner);
            yield* boards.deleteItem(gone.itemId);
            const left = yield* getItem(first.itemId);
            assert.strictEqual(left.status, "needs-you");
            assert.include(left.attention?.message ?? "", '"Show the new field"');
            assert.include(left.attention?.message ?? "", "deleted or given up");
            assert.isTrue(left.mergeGroupId == null);
            assert.isFalse(landedOnMain(world, first.itemId));
            // Going on without it is no approval either.
            yield* boards.retryItem(first.itemId, "front");
            yield* passes;
            const ordinary = yield* getItem(first.itemId);
            assert.strictEqual(ordinary.status, "ready-to-release");
            assert.isNull(ordinary.mergeAfter ?? null);
            yield* boards.shipRelease({ projectId, itemIds: [first.itemId] });
            yield* passes;
            assert.strictEqual((yield* getItem(first.itemId)).status, "done");
          }),
        ),
      ),
  );

  it.effect("merge group: a hold on one ticket and a pause of the board hold all of them", () =>
    heldMerges("auto", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const { first, second, lead } = yield* checkedPair(world);
          yield* boards.setMergeAfter({ itemId: second, condition: { kind: "release" } }, owner);
          yield* passes;
          const parked = yield* getItem(first);
          assert.strictEqual(parked.status, "ready-to-release");
          assert.isNull(parked.releaseThreadId);
          yield* boards.liftMergeAfter(second, owner);
          yield* passes;
          yield* auditedLead(first);

          yield* boards.updateBoard({ projectId, status: "paused" });
          for (const itemId of [first, second]) {
            assert.strictEqual((yield* getItem(itemId)).status, "ready-to-release");
          }
          yield* passes;
          assert.strictEqual((yield* getItem(first)).status, "ready-to-release");
          yield* boards.updateBoard({ projectId, status: "running" });
          yield* passes;
          const again = yield* auditedLead(first);
          assert.strictEqual(again.reviewRound, lead.reviewRound);
          yield* approveRelease(again.releaseThreadId);
          yield* passes;
          yield* assertLandedTogether(world, { first, second });
        }),
      ),
    ),
  );

  it.effect("merge group: Merge anyway never lands a held ticket without the others", () =>
    heldMerges("manual", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const ids = yield* groupedPair(world);
          yield* boards.setMergeAfter({ itemId: ids.first, condition: { kind: "release" } }, owner);
          yield* passReview(world, ids.first);
          yield* passReview(world, ids.second);
          yield* passes;
          const before = mainHead(world);
          const { mergeAfter } = yield* getItem(ids.first);
          assert.strictEqual(
            yield* refusalOf(
              boards.mergeAnyway({ itemId: ids.first, expectedSetAt: mergeAfter!.setAt }, owner),
            ),
            '"Add shared schema" merges together with "Show the new field", so it cannot merge alone. Lift its hold, or undo the group first.',
          );
          const { heldItems } = yield* boards.releasePreview(projectId);
          assert.deepStrictEqual(
            heldItems?.[0]?.mergeGroup?.members.map(({ itemId }) => itemId),
            [ids.first, ids.second],
          );
          yield* passes;
          assert.strictEqual(mainHead(world), before);
          assert.deepStrictEqual((yield* getItem(ids.first)).mergeAfter, mergeAfter);
        }),
      ),
    ),
  );

  it.effect("merge group: asks the owner when its merge cannot start for 30 minutes", () =>
    heldMerges("auto", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const sql = yield* SqlClient.SqlClient;
          const ids = yield* groupedPair(world);
          yield* sql`CREATE TEMP TRIGGER deny_releases BEFORE INSERT ON vibe_releases
            BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`;
          yield* passReview(world, ids.first);
          yield* passReview(world, ids.second);
          yield* boards.reconcileMergeWaits(projectId);
          const waited = Effect.fn("test.waited")(function* (millis: number) {
            yield* TestClock.adjust(Duration.millis(millis));
            yield* boards.reconcileMergeWaits(projectId);
            return yield* getItem(ids.first);
          });
          assert.strictEqual(
            (yield* waited(VIBE_MERGE_STALL_MS - 60_000)).status,
            "ready-to-release",
          );
          const stopped = yield* waited(60_000);
          assert.strictEqual(stopped.status, "needs-you");
          assert.match(
            stopped.attention?.message ?? "",
            /^Every ticket in this merge group passed, but the merge could not start for 30 minutes: .+\. Nothing landed\. Retry merge, or undo the group\.$/u,
          );
          assert.strictEqual((yield* getItem(ids.second)).status, "ready-to-release");

          yield* sql`DROP TRIGGER deny_releases`;
          yield* boards.retryItem(ids.first, "front");
          yield* passes;
          for (const itemId of [ids.first, ids.second]) {
            assert.strictEqual((yield* getItem(itemId)).status, "done");
          }
        }),
      ),
    ),
  );

  it.effect("merge group: refuses tickets that cannot land in one step", () =>
    heldMerges("manual", (world, boot) =>
      boot(
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const store = yield* VibeStore;
          const a = yield* queue("First");
          const b = yield* queue("Second");
          const c = yield* queue("Third");
          const group = (itemId: VibeItemId, ...itemIds: Array<VibeItemId>) =>
            boards.setMergeGroup({ itemId, itemIds }, owner);
          assert.include(yield* refusalOf(group(a.itemId, a.itemId)), "at least one other");
          assert.include(
            yield* refusalOf(group(a.itemId, VibeItemId.make("missing"))),
            "not found",
          );

          // Waiting for each other, directly or through a third ticket.
          const after = (itemId: VibeItemId, target: VibeItemId) =>
            boards.setMergeAfter(
              { itemId, condition: { kind: "items", itemIds: [target] } },
              owner,
            );
          yield* after(b.itemId, a.itemId);
          assert.include(
            yield* refusalOf(group(a.itemId, b.itemId)),
            "waits for another one of them",
          );
          yield* boards.liftMergeAfter(b.itemId, owner);
          yield* after(b.itemId, c.itemId);
          yield* after(c.itemId, a.itemId);
          assert.include(yield* refusalOf(group(a.itemId, b.itemId)), "wait for themselves");
          yield* boards.liftMergeAfter(c.itemId, owner);
          yield* boards.liftMergeAfter(b.itemId, owner);

          yield* group(a.itemId, b.itemId);
          assert.include(yield* refusalOf(group(c.itemId, b.itemId)), "already merges together");
          assert.include(yield* refusalOf(after(a.itemId, b.itemId)), "merge");
          yield* after(c.itemId, a.itemId);
          assert.include(yield* refusalOf(after(b.itemId, c.itemId)), "cycle");
          yield* boards.liftMergeAfter(c.itemId, owner);

          // Changing the group: the third ticket joins and the second one leaves.
          const changed = yield* group(a.itemId, c.itemId);
          assert.sameMembers(changed.mergeGroup?.members.map(({ itemId }) => itemId) ?? [], [
            a.itemId,
            c.itemId,
          ]);
          assert.isTrue((yield* getItem(b.itemId)).mergeGroupId == null);

          yield* store.saveItem({
            ...(yield* getItem(b.itemId)),
            releaseTargetBranch: "next" as never,
          });
          assert.include(yield* refusalOf(group(a.itemId, b.itemId)), "same target branch");
        }),
      ),
    ),
  );

  describe("work contained in another ticket", () => {
    const mark = (itemId: VibeItemId, containedInItemId: VibeItemId | null) =>
      Effect.flatMap(VibeBoards, (boards) =>
        boards.setContainedIn({ itemId, containedInItemId }, owner),
      );
    const refusal = <A, R>(attempt: Effect.Effect<A, { readonly message: string }, R>) =>
      Effect.map(Effect.flip(attempt), (error) => error.message);
    const author = ["-c", "user.name=Test", "-c", "user.email=work@example.com"];
    const commitFile = (dir: string, file: string) => {
      NodeFS.writeFileSync(NodePath.join(dir, file), "Acme\n");
      git(dir, "add", "--all");
      git(dir, ...author, "commit", "-m", file);
      return git(dir, "rev-parse", "HEAD");
    };
    /** Merges the tickets' branches into the container's, as its Builder would. */
    const bringAlong = Effect.fn("test.bringAlong")(function* (
      container: VibeItemId,
      ...items: Array<VibeItemId>
    ) {
      const { worktreePath } = yield* getItem(container);
      for (const itemId of items) {
        const { branch } = yield* getItem(itemId);
        git(worktreePath!, ...author, "merge", "--no-edit", branch!);
      }
    });
    /** A ticket that was started, committed a file and went back to the queue. */
    const requeuedItem = Effect.fn("test.requeuedItem")(function* (world: World, title: string) {
      const boards = yield* VibeBoards;
      const { itemId, worktreePath } = yield* startItem(world, title);
      commitFile(worktreePath!, `${itemId}.txt`);
      yield* boards.moveItem({ itemId, beforeItemId: null });
      // Moving a ticket to the front of an empty queue stops automatic pickup.
      yield* boards.updateBoard({ projectId, status: "running", autoDequeue: true });
      return yield* getItem(itemId);
    });
    /** Passes the container's review and ships it. */
    const land = Effect.fn("test.land")(function* (world: World, itemId: VibeItemId) {
      const boards = yield* VibeBoards;
      yield* passReview(world, itemId);
      yield* boards.shipRelease({ projectId, itemIds: [itemId] });
      yield* passes;
      const landed = yield* getItem(itemId);
      assert.strictEqual(landed.status, "done");
      return landed;
    });
    const assertWaits = Effect.fn("test.assertWaits")(function* (
      itemId: VibeItemId,
      status: VibeItemRecord["status"],
    ) {
      const boards = yield* VibeBoards;
      const item = yield* getItem(itemId);
      assert.strictEqual(item.status, status);
      assert.isNull(item.attention);
      assert.isTrue(isVibeContained(item));
      assert.notInclude(yield* slotHolderIds, itemId);
      assert.strictEqual((yield* boards.overview).boards[0]?.counts.needsYou, 0);
      return item;
    });
    const assertNeedsYou = Effect.fn("test.assertNeedsYou")(function* (
      before: VibeItemRecord,
      text: string,
    ) {
      const item = yield* getItem(before.itemId);
      assert.strictEqual(item.status, "needs-you");
      assert.strictEqual(item.attention?.kind, "merge-blocked");
      assert.include(item.attention?.message, text);
      assert.include(item.attention?.message, "Nothing was closed or deleted.");
      assert.isNull(item.mergedCommit);
      assert.strictEqual(item.branch, before.branch);
      assert.strictEqual(item.worktreePath, before.worktreePath);
      return item;
    });
    const releases = Effect.flatMap(VibeStore, (store) =>
      store.listRecentAndActiveReleases(projectId, 20),
    );

    it.effect("closes at the other ticket's commit, with no agent, release or deploy", () =>
      heldMerges("manual", (world, boot) =>
        Effect.gen(function* () {
          const ids = yield* boot(
            Effect.gen(function* () {
              const boards = yield* VibeBoards;
              yield* boards.updateBoard({
                projectId,
                deployMode: "auto",
                deployPrompt: "Deploy the Acme site.",
              });
              const container = yield* startItem(world, "Add shared schema");
              const staged = yield* stagedItem(world, "Show the new field");
              const queued = yield* requeuedItem(world, "Rename the field");
              yield* mark(staged.itemId, container.itemId);
              yield* mark(queued.itemId, container.itemId);
              const other = yield* queue("Tidy the footer");
              const turns = turnStarts(world).length;
              yield* passes;
              yield* assertWaits(staged.itemId, "ready-to-release");
              yield* assertWaits(queued.itemId, "queued");
              // The free place goes to the ticket behind it in the queue.
              assert.sameMembers([...(yield* slotHolderIds)], [container.itemId, other.itemId]);
              assert.strictEqual(turnStarts(world).length, turns + 1);
              const text = (yield* notesOf(queued.itemId)).join("\n");
              assert.include(text, 'Contained in "Add shared schema", marked by the owner');
              return {
                staged: staged.itemId,
                queued: queued.itemId,
                container: container.itemId,
                other: other.itemId,
              };
            }),
          );
          yield* boot(
            Effect.gen(function* () {
              yield* passes;
              const inside = [
                yield* assertWaits(ids.staged, "ready-to-release"),
                yield* assertWaits(ids.queued, "queued"),
              ];
              assert.sameMembers([...(yield* slotHolderIds)], [ids.container, ids.other]);
              yield* bringAlong(ids.container, ids.staged, ids.queued);
              const prompts = inside.map((item) => promptsOf(world, item));
              const landed = yield* land(world, ids.container);
              for (const [index, before] of inside.entries()) {
                const done = yield* getItem(before.itemId);
                assert.strictEqual(done.status, "done");
                assert.strictEqual(done.mergedCommit, landed.mergedCommit);
                assert.strictEqual(done.reviewRound, before.reviewRound);
                assert.strictEqual(promptsOf(world, done), prompts[index]);
                assert.isNull(done.releaseVersion);
                assert.isNull(done.mergeAfter ?? null);
                const text = (yield* notesOf(done.itemId)).join("\n");
                assert.include(
                  text,
                  `Done: "Add shared schema" brought this ticket's work into main at ${landed.mergedCommit!.slice(0, 10)}.`,
                );
              }
              const [release, ...others] = yield* releases;
              assert.deepStrictEqual(release?.itemIds, [ids.container]);
              assert.lengthOf(others, 0);
            }),
          );
        }),
      ),
    );

    it.effect("keeps a ticket open when part of its work is missing, and merges the rest", () =>
      heldMerges("manual", (world, boot) =>
        boot(
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const container = yield* startItem(world, "Add shared schema");
            const building = yield* startItem(world, "Show the new field");
            const first = commitFile(building.worktreePath!, "first.txt");
            yield* passReview(world, building.itemId);
            const staged = yield* getItem(building.itemId);
            assert.strictEqual(staged.status, "ready-to-release");
            const queued = yield* requeuedItem(world, "Rename the field");
            for (const { itemId } of [staged, queued]) yield* mark(itemId, container.itemId);
            // Only the first commit of each comes along.
            yield* bringAlong(container.itemId, queued.itemId);
            git(container.worktreePath!, ...author, "merge", "--no-edit", first);
            commitFile(queued.worktreePath!, "more.txt");
            yield* land(world, container.itemId);
            for (const before of [staged, queued]) {
              const item = yield* assertNeedsYou(before, "part of this ticket's work did not come");
              assert.isTrue(
                NodeFS.existsSync(NodePath.join(item.worktreePath!, `${item.itemId}.txt`)),
              );
              git(world.workspaceRoot, "rev-parse", "--verify", `refs/heads/${item.branch}`);
            }
            assert.strictEqual((yield* boards.overview).boards[0]?.counts.needsYou, 2);

            // A ticket that never passed a review cannot be merged by another route either.
            const hold = boards.setMergeAfter(
              { itemId: queued.itemId, condition: { kind: "release" } },
              owner,
            );
            assert.include(yield* refusal(hold), "not passed its review");
            assert.include(
              yield* refusal(boards.liftMergeAfter(queued.itemId, owner)),
              "no merge to go on with",
            );
            const { mergeAfter } = yield* getItem(queued.itemId);
            assert.include(
              yield* refusal(
                boards.mergeAnyway(
                  { itemId: queued.itemId, expectedSetAt: mergeAfter!.setAt },
                  owner,
                ),
              ),
              "not passed its review",
            );
            assert.include(
              yield* refusal(boards.acceptItem({ itemId: queued.itemId })),
              "not passed its review",
            );
            const back = yield* boards.retryItem(queued.itemId, "front");
            assert.strictEqual(back.status, "queued");
            assert.isUndefined(back.mergeAfter);
            assert.isTrue((yield* getItem(queued.itemId)).mergeResolution == null);
            yield* passes;
            assert.strictEqual((yield* getItem(queued.itemId)).status, "working");

            // Passed work keeps its review and waits for the usual approval.
            yield* boards.retryItem(staged.itemId, "front");
            yield* passes;
            const again = yield* getItem(staged.itemId);
            assert.strictEqual(again.status, "ready-to-release");
            assert.isNull(again.mergeAfter ?? null);
            assert.strictEqual(again.reviewRound, staged.reviewRound);
            yield* boards.shipRelease({ projectId, itemIds: [staged.itemId] });
            yield* passes;
            assert.strictEqual((yield* getItem(staged.itemId)).status, "done");
            assert.isTrue(landedOnMain(world, staged.itemId));
          }),
        ),
      ),
    );

    it.effect("never closes uncommitted or missing work, and asks Git again when it fails", () =>
      heldMerges("manual", (world, boot) =>
        Effect.gen(function* () {
          const ids = yield* boot(
            Effect.gen(function* () {
              const boards = yield* VibeBoards;
              const container = yield* startItem(world, "Add shared schema");
              const dirty = yield* stagedItem(world, "Show the new field");
              const unreadable = yield* requeuedItem(world, "Rename the field");
              const never = yield* queue("Write the changelog");
              for (const { itemId } of [dirty, unreadable, never]) {
                yield* mark(itemId, container.itemId);
              }
              yield* bringAlong(container.itemId, dirty.itemId, unreadable.itemId);
              NodeFS.writeFileSync(NodePath.join(dirty.worktreePath!, "draft.txt"), "draft\n");
              const away = `${unreadable.worktreePath!}-away`;
              NodeFS.renameSync(unreadable.worktreePath!, away);
              yield* land(world, container.itemId);

              yield* assertNeedsYou(dirty, "work that is not committed");
              yield* assertNeedsYou(yield* getItem(never.itemId), "no commits of its own");
              const waiting = yield* getItem(unreadable.itemId);
              assert.strictEqual(waiting.status, "queued");
              assert.isNull(waiting.attention);
              assert.strictEqual(vibeContainedIn(waiting)?.checkFailed?.attempts, 1);
              const text = (yield* notesOf(unreadable.itemId)).join("\n");
              assert.include(text, "Git could not check yet");
              // It does not ask on every pass.
              yield* passes;
              assert.strictEqual(
                vibeContainedIn(yield* getItem(unreadable.itemId))?.checkFailed?.attempts,
                1,
              );
              yield* TestClock.adjust(Duration.minutes(1));
              yield* passes;
              assert.strictEqual(
                vibeContainedIn(yield* getItem(unreadable.itemId))?.checkFailed?.attempts,
                2,
              );
              // The other ticket's row is no longer needed for the check.
              yield* boards.clearDone({ projectId });
              NodeFS.renameSync(away, unreadable.worktreePath!);
              return { unreadable: unreadable.itemId };
            }),
          );
          yield* boot(
            Effect.gen(function* () {
              const boards = yield* VibeBoards;
              yield* passes;
              assert.strictEqual((yield* getItem(ids.unreadable)).status, "queued");
              yield* boards.updateBoard({ projectId, status: "paused" });
              yield* TestClock.adjust(Duration.minutes(2));
              yield* passes;
              assert.strictEqual((yield* getItem(ids.unreadable)).status, "done");
            }),
          );
        }),
      ),
    );

    it.effect("needs the owner when the other ticket is deleted before it lands", () =>
      heldMerges("manual", (world, boot) =>
        boot(
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const staged = yield* stagedItem(world, "Show the new field");
            const requeued = yield* requeuedItem(world, "Rename the field");
            yield* boards.updateBoard({ projectId, autoDequeue: false });
            const container = yield* queue("Add shared schema");
            for (const { itemId } of [staged, requeued]) yield* mark(itemId, container.itemId);
            yield* boards.updateItem({ itemId: container.itemId, title: "Add the schema" });
            yield* passes;
            assert.strictEqual(
              vibeContainedIn(yield* getItem(staged.itemId))?.target.title,
              "Add the schema",
            );
            yield* boards.deleteItem(container.itemId);
            yield* passes;
            for (const before of [staged, requeued]) {
              yield* assertNeedsYou(
                before,
                `"Add the schema", which contains this ticket's work, was deleted before it landed.`,
              );
            }
            // Another ticket can be named instead, and each goes back to where it waited.
            const next = yield* queue("Add the schema again");
            for (const { itemId } of [staged, requeued]) yield* mark(itemId, next.itemId);
            yield* passes;
            yield* assertWaits(staged.itemId, "ready-to-release");
            yield* assertWaits(requeued.itemId, "queued");

            // Passed work that lost its container can be approved and merged in one step.
            yield* boards.deleteItem(next.itemId);
            yield* passes;
            const { mergeAfter } = yield* assertNeedsYou(staged, "was deleted before it landed");
            yield* boards.mergeAnyway(
              { itemId: staged.itemId, expectedSetAt: mergeAfter!.setAt },
              owner,
            );
            yield* passes;
            assert.strictEqual((yield* getItem(staged.itemId)).status, "done");
            assert.isTrue(landedOnMain(world, staged.itemId));
          }),
        ),
      ),
    );

    it.effect("refuses circles of contained, held and waiting tickets from every side", () =>
      heldMerges("manual", (world, boot) =>
        boot(
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const builder = yield* startItem(world, "Building work");
            const a = yield* queue("First");
            const b = yield* queue("Second");
            const c = yield* queue("Third");
            const after = (itemId: VibeItemId, target: VibeItemId) =>
              boards.setMergeAfter(
                { itemId, condition: { kind: "items", itemIds: [target] } },
                owner,
              );
            assert.include(yield* refusal(mark(a.itemId, a.itemId)), "itself");
            assert.include(yield* refusal(mark(a.itemId, VibeItemId.make("gone"))), "not found");
            yield* mark(a.itemId, b.itemId);
            assert.include(yield* refusal(mark(b.itemId, a.itemId)), "cycle");
            yield* mark(b.itemId, c.itemId);
            assert.include(yield* refusal(mark(c.itemId, a.itemId)), "cycle");
            assert.include(yield* refusal(after(c.itemId, a.itemId)), "cycle");
            assert.isNull((yield* getItem(c.itemId)).mergeAfter ?? null);
            // A held ticket between two contained ones.
            yield* mark(b.itemId, null);
            yield* after(b.itemId, c.itemId);
            assert.include(yield* refusal(mark(c.itemId, a.itemId)), "cycle");
            // A Builder's own wait, set before and after the mark.
            yield* mark(c.itemId, builder.itemId);
            const wait = (targetItemId: VibeItemId) =>
              boards.requestMergeWait({ threadId: builder.workerThreadId!, targetItemId });
            assert.include(yield* refusal(wait(a.itemId)), "cycle");
            yield* mark(c.itemId, null);
            yield* wait(a.itemId);
            assert.include(yield* refusal(mark(c.itemId, builder.itemId)), "cycle");
          }),
        ),
      ),
    );

    it.effect("cannot be in a merge group, from either side", () =>
      heldMerges("manual", (world, boot) =>
        boot(
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            yield* boards.updateBoard({ projectId, autoDequeue: false });
            const a = yield* queue("First");
            const b = yield* queue("Second");
            const c = yield* queue("Third");
            const group = (itemId: VibeItemId, ...itemIds: Array<VibeItemId>) =>
              boards.setMergeGroup({ itemId, itemIds }, owner);
            yield* group(a.itemId, b.itemId);
            assert.include(yield* refusal(mark(a.itemId, c.itemId)), "Undo that group first");
            assert.isNull((yield* getItem(a.itemId)).mergeAfter ?? null);

            // A grouped ticket can contain another one, but not one that its group waits for.
            const after = (itemId: VibeItemId, target: VibeItemId) =>
              boards.setMergeAfter(
                { itemId, condition: { kind: "items", itemIds: [target] } },
                owner,
              );
            yield* after(b.itemId, c.itemId);
            assert.include(yield* refusal(mark(c.itemId, a.itemId)), "cycle");
            yield* boards.liftMergeAfter(b.itemId, owner);
            yield* mark(c.itemId, a.itemId);
            assert.include(yield* refusal(after(b.itemId, c.itemId)), "cycle");
            const d = yield* queue("Fourth");
            for (const attempt of [group(c.itemId, d.itemId), group(d.itemId, c.itemId)]) {
              assert.include(yield* refusal(attempt), "Take that mark off first");
            }
            yield* boards.clearMergeGroup(a.itemId, owner);
            assert.include(yield* refusal(group(a.itemId, c.itemId)), "Take that mark off first");
            assert.isTrue(isVibeContained(yield* getItem(c.itemId)));
            yield* mark(c.itemId, null);
            yield* group(c.itemId, d.itemId);
          }),
        ),
      ),
    );

    it.effect("cannot join a merge group unreviewed after its container is gone", () =>
      heldMerges("auto", (world, boot) =>
        boot(
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const before = mainHead(world);
            const requeued = yield* requeuedItem(world, "Rename the field");
            yield* boards.updateBoard({ projectId, autoDequeue: false });
            const container = yield* queue("Add shared schema");
            const other = yield* queue("Tidy the footer");
            yield* mark(requeued.itemId, container.itemId);
            yield* boards.deleteItem(container.itemId);
            yield* passes;
            yield* assertNeedsYou(requeued, "was deleted before it landed");
            const group = boards.setMergeGroup(
              { itemId: other.itemId, itemIds: [requeued.itemId] },
              owner,
            );
            assert.include(yield* refusal(group), "has not passed its review yet");
            yield* passes;
            yield* assertNeedsYou(requeued, "was deleted before it landed");
            yield* boards.retryItem(requeued.itemId, "end");
            assert.strictEqual((yield* getItem(requeued.itemId)).status, "queued");
            yield* group;
            yield* passes;
            assert.strictEqual((yield* getItem(requeued.itemId)).status, "queued");
            assert.strictEqual(mainHead(world), before);
          }),
        ),
      ),
    );

    it.effect("closes when the ticket that took its work in lands, also after a merge group", () =>
      heldMerges("auto", (world, boot) =>
        boot(
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const pair = yield* conflictedPair(world);
            yield* boards.clearMergeGroup(pair.second, owner);
            yield* boards.cancelMerge(pair.first, owner);
            yield* mark(pair.first, pair.second);
            yield* passes;
            yield* assertWaits(pair.first, "ready-to-release");

            yield* fitSecond(pair);
            yield* passReview(world, pair.second);
            yield* passes;
            const landed = yield* getItem(pair.second);
            assert.strictEqual(landed.status, "done");
            assert.strictEqual(landed.mergedCommit, mainHead(world));
            const closed = yield* getItem(pair.first);
            assert.strictEqual(closed.status, "done");
            assert.strictEqual(closed.mergedCommit, landed.mergedCommit);
          }),
        ),
      ),
    );

    it.effect("closes when the ticket that contains it lands with its merge group", () =>
      heldMerges("auto", (world, boot) =>
        boot(
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            yield* boards.updateBoard({
              projectId,
              maxConcurrentAgents: 3,
              deployMode: "auto",
              deployPrompt: "Deploy the Acme site.",
            });
            const pair = yield* groupedPair(world);
            const requeued = yield* requeuedItem(world, "Rename the field");
            yield* mark(requeued.itemId, pair.second);
            yield* bringAlong(pair.second, requeued.itemId);
            yield* passReview(world, pair.first);
            yield* passes;
            yield* assertWaits(requeued.itemId, "queued");
            yield* passReview(world, pair.second);
            yield* passes;
            yield* assertLandedTogether(world, pair);
            const closed = yield* getItem(requeued.itemId);
            assert.strictEqual(closed.status, "done");
            assert.strictEqual(closed.mergedCommit, mainHead(world));
            // The group's own release and deploy are the only ones.
            assert.lengthOf(yield* releases, 1);
          }),
        ),
      ),
    );

    it.effect("can be changed and undone, and nothing else touches the ticket until then", () =>
      heldMerges("manual", (world, boot) =>
        boot(
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const container = yield* startItem(world, "Add shared schema");
            const staged = yield* stagedItem(world, "Show the new field");
            const queued = yield* requeuedItem(world, "Rename the field");
            const other = yield* queue("Add the parser");
            assert.include(yield* refusal(mark(staged.itemId, null)), "not marked");
            for (const { itemId } of [staged, queued]) {
              yield* mark(itemId, container.itemId);
              const changed = yield* boards.setContainedIn(
                { itemId, containedInItemId: other.itemId },
                chat,
              );
              assert.strictEqual(vibeContainedIn(changed)?.target.title, "Add the parser");
              assert.deepStrictEqual(changed.mergeAfter?.setBy, chat);
              assert.include(
                yield* refusal(
                  boards.setMergeAfter({ itemId, condition: { kind: "release" } }, owner),
                ),
                'contained in "Add the parser"',
              );
              assert.include(
                yield* refusal(
                  boards.mergeAnyway({ itemId, expectedSetAt: changed.mergeAfter!.setAt }, owner),
                ),
                'contained in "Add the parser"',
              );
            }
            const contained = 'contained in "Add the parser"';
            assert.include(yield* refusal(boards.startItem(queued.itemId)), contained);
            assert.include(yield* refusal(boards.resetItem(queued.itemId)), contained);
            assert.include(
              yield* refusal(
                boards.updateItem({
                  itemId: queued.itemId,
                  schedule: { kind: "interval", everyMinutes: 60 },
                }),
              ),
              contained,
            );
            assert.include(
              yield* refusal(boards.rejectReleaseItem({ itemId: staged.itemId })),
              contained,
            );
            const shipping = yield* refusal(
              boards.shipRelease({ projectId, itemIds: [staged.itemId] }),
            );
            assert.include(shipping, "Contained in Add the parser");
            assert.include(shipping, "Take the mark off");
            // Switching to automatic release merges nothing that is contained.
            yield* boards.updateBoard({ projectId, releaseApproval: "auto" });
            yield* passes;
            yield* assertWaits(staged.itemId, "ready-to-release");
            yield* boards.updateBoard({ projectId, releaseApproval: "manual" });

            // Undone, passed work waits for approval again and the other one for its turn.
            const back = yield* mark(staged.itemId, null);
            assert.strictEqual(back.status, "ready-to-release");
            assert.isUndefined(back.mergeAfter);
            assert.strictEqual((yield* boards.overview).boards[0]?.counts.readyToRelease, 1);
            yield* passes;
            assert.isFalse(landedOnMain(world, staged.itemId));
            // While the board is paused, what is left is an ordinary hold that has ended.
            yield* mark(staged.itemId, container.itemId);
            yield* boards.updateBoard({ projectId, status: "paused", releaseApproval: "auto" });
            const ended = yield* mark(staged.itemId, null);
            assert.isNull(vibeContainedIn(ended));
            assert.isDefined(ended.mergeAfter?.metAt);
            yield* boards.updateBoard({ projectId, releaseApproval: "manual" });
            yield* boards.updateBoard({ projectId, status: "running" });
            yield* passes;
            assert.isNull((yield* getItem(staged.itemId)).mergeAfter ?? null);
            // The older way to end a hold ends this one too.
            const lifted = yield* boards.liftMergeAfter(queued.itemId, owner);
            assert.strictEqual(lifted.status, "queued");
            assert.isUndefined(lifted.mergeAfter);
            yield* boards.updateBoard({ projectId, maxConcurrentAgents: 3 });
            yield* passes;
            assert.strictEqual((yield* getItem(queued.itemId)).status, "working");
            assert.include(yield* refusal(mark(queued.itemId, container.itemId)), "back to Queue");

            // A hold stands until its owner lifts it, and stopped work can be marked.
            yield* boards.setMergeAfter(
              { itemId: staged.itemId, condition: { kind: "release" } },
              owner,
            );
            assert.include(yield* refusal(mark(staged.itemId, container.itemId)), "Lift the hold");
            yield* boards.liftMergeAfter(staged.itemId, owner);
            yield* boards.shipRelease({ projectId, itemIds: [staged.itemId] });
            assert.include(
              yield* refusal(mark(staged.itemId, container.itemId)),
              "Cancel its merge first",
            );
            yield* boards.cancelMerge(staged.itemId, owner);
            yield* mark(staged.itemId, container.itemId);
            yield* assertWaits(staged.itemId, "ready-to-release");
            yield* bringAlong(container.itemId, staged.itemId);
            yield* land(world, container.itemId);
            assert.strictEqual((yield* getItem(staged.itemId)).status, "done");
            // Its cancelled approval ended with it, so no release waits for it.
            assert.isFalse(
              (yield* releases).some(({ status }) =>
                ["shipping", "changes-requested"].includes(status),
              ),
            );
          }),
        ),
      ),
    );

    it.effect("moves stopped work back to the queue, without a slot or a new prompt", () =>
      heldMerges("manual", (world, boot) =>
        boot(
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const store = yield* VibeStore;
            const stopped = yield* startItem(world, "Rename the field");
            const container = yield* startItem(world, "Add shared schema");
            const now = DateTime.formatIso(yield* DateTime.now);
            yield* store.saveItem({
              ...(yield* getItem(stopped.itemId)),
              status: "needs-you",
              attention: { kind: "review-cap", message: "It used every review round.", at: now },
            });
            const turns = turnStarts(world).length;
            yield* mark(stopped.itemId, container.itemId);
            yield* passes;
            yield* assertWaits(stopped.itemId, "queued");
            assert.strictEqual(turnStarts(world).length, turns);
            assert.strictEqual((yield* boards.overview).boards[0]?.counts.needsYou, 0);
          }),
        ),
      ),
    );

    it.effect("closes a chain, also when its last ticket had already landed", () =>
      heldMerges("manual", (world, boot) =>
        boot(
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            yield* boards.updateBoard({ projectId, maxConcurrentAgents: 3 });
            const container = yield* startItem(world, "Add shared schema");
            const middle = yield* stagedItem(world, "Show the new field");
            const inner = yield* requeuedItem(world, "Rename the field");
            const held = yield* queue("Announce the field");
            yield* bringAlong(container.itemId, middle.itemId, inner.itemId);
            yield* boards.setMergeAfter(
              { itemId: held.itemId, condition: { kind: "items", itemIds: [inner.itemId] } },
              owner,
            );
            yield* mark(inner.itemId, middle.itemId);
            const landed = yield* land(world, container.itemId);
            yield* assertWaits(inner.itemId, "queued");
            yield* mark(middle.itemId, container.itemId);
            yield* passes;
            yield* passes;
            for (const { itemId } of [middle, inner]) {
              const done = yield* getItem(itemId);
              assert.strictEqual(done.status, "done");
              assert.strictEqual(done.mergedCommit, landed.mergedCommit);
            }
            assert.isNull((yield* getItem(held.itemId)).mergeAfter ?? null);
          }),
        ),
      ),
    );
  });
});
