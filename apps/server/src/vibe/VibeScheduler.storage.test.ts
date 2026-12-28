// @effect-diagnostics nodeBuiltinImport:off - The worktree test builds a throwaway git repository in a temp directory.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  MessageId,
  VibeReleaseId,
  ThreadId,
  VIBE_MAX_ITEM_ATTACHMENTS,
  VIBE_MAX_WORKTREE_RESERVE_BYTES,
  VIBE_RELEASE_THREAD_ID_PREFIX,
  VibeItemId,
  VibeReviewId,
  type OrchestrationThreadShell,
  type UploadChatImageAttachment,
  type VibeDisciplineGrade,
} from "@t3tools/contracts";
import { recordServerTrace } from "../observability/serverTrace.test-fixture.ts";
import { vi } from "vite-plus/test";
import { driveOf, listSpacePromises, openSpaceClaim } from "./spacePromises.ts";
import { journalPath } from "./vibeSparse.ts";
import { deriveJobScratchDir, provisionManagedScratchDir } from "./vibeScratch.ts";
import { resolveVerificationRunsDirectory } from "./verification/VibeVerification.ts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ServerConfig } from "../config.ts";
import {
  VibeStore,
  type VibeItemRecord,
  type VibeReleaseRecord,
} from "../persistence/Services/VibeStore.ts";
import {
  expectedVibeWorktreePath,
  REVIEW_WORKTREE_ADD_TIMEOUT_MS,
  vibeBranchName,
  vibeReviewWorktreePath,
  VibeGitError,
} from "./vibeGit.ts";
import { makeInitialReleaseRecord, VibeBoards } from "./VibeBoards.ts";
import { VIBE_SCHEDULER_STEP_TIMEOUT_MS, VibeScheduler } from "./VibeScheduler.ts";
import {
  type World,
  drainSettled,
  fakeBackupDrive,
  getItem,
  gradeAndSettle,
  handInAndOpenReview,
  makeLayer,
  makeRepository,
  needsYou,
  newWorld,
  passingGrades,
  projectId,
  runGit,
  setUp,
  spaceWaitOf,
  startItem,
} from "./VibeScheduler.test-fixture.ts";

describe("VibeBoards", () => {
  it.effect(
    "C2 sizes an 8192-entry tree once across blocked drains and admits the item only after recovery",
    () => {
      const world = newWorld();
      const scratch = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-sized-")),
      );
      const repo = NodePath.join(scratch, "repo");
      const worktreesDir = NodePath.join(scratch, "worktrees");
      makeRepository(repo);
      world.workspaceRoot = repo;
      const previous = process.env.T3CODE_VIBE_STORAGE;
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const write = (args: string[], input?: string) => {
          const result = runGit(repo, args, undefined, input);
          assert.strictEqual(result.exitCode, 0, result.stderr);
          return result.stdout.trim();
        };
        // Reuse one compressible blob. The fixture never checks out the 32 GiB tree.
        const oid = write(["hash-object", "-w", "--stdin"], "a".repeat(4 * 1024 ** 2));
        const rows = Array.from(
          { length: 8192 },
          (_, i) => "100644 blob " + oid + "\tasset-" + i + "\n",
        );
        const tree = write(["mktree"], rows.join(""));
        const tip = write(["commit-tree", tree, "-m", "Large fixture"]);
        write(["branch", "large", tip]);
        yield* boards.updateBoard({ projectId, targetBranch: "large" });
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        process.env.T3CODE_VIBE_STORAGE = JSON.stringify({
          [projectId]: { reserveBytes: Number.MAX_SAFE_INTEGER },
        });
        const calls = vi.spyOn(boards.git, "run");
        const materialize = boards.git.createWorktree;
        const create = vi.spyOn(boards.git, "createWorktree").mockImplementation((input) => {
          if (input.baseBranch !== "main" || input.startCommit !== write(["rev-parse", "main"]))
            return Effect.die("Unexpected materialization");
          return materialize(input);
        });
        const item = yield* boards.createItem({
          projectId,
          title: "Budget trace",
          description: "Check admission",
        });
        yield* scheduler.drain;
        const blocked = yield* getItem(item.itemId);
        assert.strictEqual(blocked.status, "queued");
        assert.isNull(blocked.attention);
        assert.isNull(blocked.worktreePath);
        const first = calls.mock.calls.length;
        for (let i = 0; i < 8; i++) yield* scheduler.drain;
        const listings = calls.mock.calls.filter(([, args]) => args[0] === "ls-tree");
        const polls = calls.mock.calls.slice(first);
        const probes = polls.filter(([, args]) => args.some((arg) => arg.endsWith("^{tree}")));
        yield* Effect.logInfo("C2 Git trace", {
          entries: 8192,
          drains: 8,
          initialGitCalls: first,
          pollGitCalls: polls.length,
          treeProbes: probes.length,
          objectSizeListings: listings.length,
          createCalls: create.mock.calls.length,
          outputLimit: listings[0]?.[2]?.maxOutputBytes,
        });
        assert.lengthOf(listings, 1);
        assert.strictEqual(listings[0]![1].at(-1), tree);
        assert.strictEqual(listings[0]![2]?.maxOutputBytes, 8 * 1024 ** 2);
        assert.lengthOf(probes, 8);
        assert.isAtMost(polls.length, 8 * 6);
        assert.lengthOf(create.mock.calls, 0);
        assert.isFalse(NodeFS.existsSync(worktreesDir));
        assert.strictEqual((yield* getItem(item.itemId)).updatedAt, blocked.updatedAt);
        yield* boards.updateBoard({ projectId, targetBranch: "main" });
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        process.env.T3CODE_VIBE_STORAGE = JSON.stringify({ [projectId]: { reserveBytes: 1 } });
        calls.mockRestore();
        yield* scheduler.drain;
        const started = yield* getItem(item.itemId);
        assert.lengthOf(create.mock.calls, 1);
        create.mockRestore();
        assert.strictEqual(started.status, "working");
        assert.ok(started.worktreePath);
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(started.worktreePath, "app.txt"), "utf8"),
          "initial",
        );
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true, worktreesDir })),
        Effect.ensuring(
          Effect.sync(() => {
            if (previous === undefined) delete process.env.T3CODE_VIBE_STORAGE;
            else process.env.T3CODE_VIBE_STORAGE = previous;
            NodeFS.rmSync(scratch, { recursive: true, force: true });
          }),
        ),
      );
    },
  );

  const projectFolderTest = <E>(
    name: string,
    body: (paths: {
      readonly world: World;
      readonly scratch: string;
      readonly repo: string;
      readonly worktreesDir: string;
      /** Only configured with `options.backup`. */
      readonly backupWorktreesDir: string;
      /** What the owner saves in Settings, read afresh each time. */
      readonly settings: { -readonly [Key in keyof ServerSettings]: ServerSettings[Key] };
    }) => Effect.Effect<void, E, Layer.Success<ReturnType<typeof makeLayer>>>,
    options: { readonly backup?: boolean } = {},
  ) =>
    it.effect(name, () => {
      const world = newWorld();
      const scratch = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-project-folder-")),
      );
      const repo = NodePath.join(scratch, "acme");
      const worktreesDir = NodePath.join(scratch, "default-worktrees");
      const backupWorktreesDir = NodePath.join(scratch, "backup-worktrees");
      makeRepository(repo);
      world.workspaceRoot = repo;
      const settings = { ...DEFAULT_SERVER_SETTINGS, backupWorktreesDir };
      return body({ world, scratch, repo, worktreesDir, backupWorktreesDir, settings }).pipe(
        Effect.provide(
          makeLayer(world, { realGit: true, worktreesDir }).pipe(
            Layer.provideMerge(
              Layer.succeed(ServerConfig, {
                attachmentsDir: NodePath.join(scratch, "state", "attachments"),
                worktreesDir,
                stateDir: NodePath.join(scratch, "state"),
                baseDir: NodePath.join(scratch, "state"),
              } as never),
            ),
            Layer.provideMerge(
              options.backup
                ? Layer.mock(ServerSettingsService)({
                    getSettings: Effect.sync(() => ({ ...settings })),
                  })
                : Layer.empty,
            ),
          ),
        ),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    });

  projectFolderTest(
    "waits in the queue while the project's folder is unavailable, never using the default drive",
    ({ scratch, worktreesDir }) =>
      Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const folder = NodePath.join(scratch, "drive", "trees");
        const updated = yield* boards.updateBoard({ projectId, worktreesDir: folder });
        assert.strictEqual(updated.board.worktreesDir, folder);
        assert.isTrue(NodeFS.existsSync(folder));
        // The drive is unplugged after the setting was saved.
        const unplugged = NodePath.join(scratch, "unplugged");
        NodeFS.renameSync(NodePath.join(scratch, "drive"), unplugged);

        const item = yield* boards.createItem({ projectId, title: "Wait", description: "" });
        yield* scheduler.drain;
        yield* scheduler.drain;
        const waiting = yield* getItem(item.itemId);
        assert.strictEqual(waiting.status, "queued");
        assert.isNull(waiting.attention);
        const wait = yield* spaceWaitOf(item.itemId);
        assert.include(wait?.message ?? "", folder);
        assert.isNull(wait?.neededBytes);
        assert.isFalse(NodeFS.existsSync(folder));
        assert.isFalse(NodeFS.existsSync(NodePath.join(worktreesDir, "acme")));

        // Other settings still save while the drive is away.
        yield* boards.updateBoard({ projectId, worktreesDir: folder, maxReviewRounds: 4 });

        NodeFS.renameSync(unplugged, NodePath.join(scratch, "drive"));
        yield* scheduler.drain;
        const started = yield* getItem(item.itemId);
        assert.strictEqual(started.status, "working");
        assert.isTrue(started.worktreePath?.startsWith(NodePath.join(folder, "acme", "vibe-")));
        assert.isUndefined(yield* spaceWaitOf(item.itemId));
      }),
  );

  projectFolderTest(
    "starts queued work that has a worktree first while space is short, but not past a hold",
    ({ world }) =>
      Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        const kept = yield* startItem(world, "Has a worktree");
        const fresh = yield* boards.createItem({ projectId, title: "New", description: "" });
        yield* boards.moveItem({ itemId: kept.itemId, beforeItemId: null });
        // More room than any test machine has. Only new checkouts have to leave it free.
        yield* boards.updateBoard({
          projectId,
          status: "running",
          maxConcurrentAgents: 2,
          worktreeReserveBytes: VIBE_MAX_WORKTREE_RESERVE_BYTES,
        });
        const queue = yield* store.listProjectItemsByStatus(projectId, ["queued"]);
        assert.deepStrictEqual(
          queue.map((item) => item.itemId),
          [fresh.itemId, kept.itemId],
        );

        yield* store.saveItem({ ...(yield* getItem(fresh.itemId)), mergePriority: true });
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(kept.itemId)).status, "queued");
        assert.strictEqual((yield* getItem(fresh.itemId)).status, "queued");

        yield* store.saveItem({ ...(yield* getItem(fresh.itemId)), mergePriority: false });
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(kept.itemId)).status, "working");
        assert.strictEqual((yield* getItem(kept.itemId)).worktreePath, kept.worktreePath);
        assert.strictEqual((yield* getItem(fresh.itemId)).status, "queued");
        const wait = yield* spaceWaitOf(fresh.itemId);
        assert.isAbove(wait?.neededBytes ?? 0, VIBE_MAX_WORKTREE_RESERVE_BYTES);
        assert.isBelow(wait?.freeBytes ?? Infinity, wait?.neededBytes ?? 0);

        yield* boards.updateBoard({ projectId, worktreeReserveBytes: null });
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(fresh.itemId)).status, "working");
      }),
  );

  projectFolderTest(
    "puts the Builder and the Reviewer in the project's folder and cleans up there after it changes",
    ({ world, scratch, worktreesDir }) =>
      Effect.gen(function* () {
        const boards = yield* setUp;
        const [first, second] = ["first", "second"].map((name) => NodePath.join(scratch, name));
        yield* boards.updateBoard({ projectId, worktreesDir: first! });
        const item = yield* startItem(world, "Chosen folder");
        assert.ok(item.worktreePath);
        assert.strictEqual(NodePath.dirname(item.worktreePath), NodePath.join(first!, "acme"));
        // An item that started before the setting changed keeps its worktree.
        yield* boards.updateBoard({ projectId, worktreesDir: second! });
        NodeFS.writeFileSync(NodePath.join(item.worktreePath, "app.txt"), "changed");
        const review = yield* handInAndOpenReview(world, item.itemId);
        const reviewPath = world.shells.get(review.reviewerThreadId)?.worktreePath;
        assert.ok(reviewPath);
        assert.strictEqual(NodePath.dirname(reviewPath), NodePath.join(second!, "acme"));
        assert.isTrue(NodeFS.existsSync(reviewPath));
        yield* boards.updateBoard({ projectId, worktreesDir: null });
        yield* gradeAndSettle(world, review, passingGrades);
        assert.isFalse(NodeFS.existsSync(reviewPath));
        yield* drainSettled;
        assert.strictEqual((yield* getItem(item.itemId)).status, "done");
        assert.isFalse(NodeFS.existsSync(item.worktreePath));
        assert.isFalse(NodeFS.existsSync(NodePath.join(worktreesDir, "acme")));
      }),
  );

  projectFolderTest(
    "keeps a review waiting until its checkout fits, without opening the reviewer",
    ({ world }) =>
      Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const item = yield* startItem(world, "Needs review");
        assert.ok(item.worktreePath);
        NodeFS.writeFileSync(NodePath.join(item.worktreePath, "app.txt"), "changed");
        yield* boards.updateBoard({
          projectId,
          worktreeReserveBytes: VIBE_MAX_WORKTREE_RESERVE_BYTES,
        });
        const review = yield* handInAndOpenReview(world, item.itemId);
        const beside = vibeReviewWorktreePath(item.worktreePath, item.itemId)!;
        assert.isFalse(world.shells.has(review.reviewerThreadId));
        assert.isFalse(NodeFS.existsSync(beside));
        assert.isNull(review.promptDispatchedAt);
        const wait = yield* spaceWaitOf(item.itemId);
        assert.isAbove(wait?.neededBytes ?? 0, VIBE_MAX_WORKTREE_RESERVE_BYTES);
        assert.isBelow(wait?.freeBytes ?? Infinity, wait?.neededBytes ?? 0);

        yield* boards.updateBoard({ projectId, worktreeReserveBytes: null });
        yield* scheduler.drain;
        const reviewing = yield* getItem(item.itemId);
        assert.strictEqual(reviewing.status, "reviewing");
        assert.strictEqual(reviewing.reviewRound, 1);
        assert.strictEqual(reviewing.activeReviewId, review.reviewId);
        assert.strictEqual(world.shells.get(review.reviewerThreadId)?.worktreePath, beside);
        assert.isUndefined(yield* spaceWaitOf(item.itemId));
      }),
  );

  /** Makes every drive report `free` bytes until `restore`, whatever this machine has. */
  const fakeFreeSpace = (free: number) => {
    const drive = { free };
    const statfs = vi
      .spyOn(NodeFS.promises, "statfs")
      .mockImplementation((async () => ({ bavail: drive.free, bsize: 1 })) as never);
    NodeModule.syncBuiltinESMExports();
    const fs = NodeModule.createRequire(import.meta.url)("node:fs") as typeof NodeFS;
    let lstat: { readonly mockRestore: () => void } | undefined;
    return {
      drive,
      /** Every test folder is on one drive otherwise. */
      putOnOwnDrive: (folder: string) => {
        const real = fs.lstatSync;
        lstat = vi.spyOn(fs, "lstatSync").mockImplementation(((path: string, options: never) => {
          const stats = real(path, options) as NodeFS.Stats | undefined;
          if (stats && typeof stats.dev === "number" && path.startsWith(folder)) stats.dev += 1;
          return stats;
        }) as never);
        NodeModule.syncBuiltinESMExports();
      },
      restore: Effect.sync(() => {
        statfs.mockRestore();
        lstat?.mockRestore();
        NodeModule.syncBuiltinESMExports();
      }),
    };
  };
  const GIB = 1024 ** 3;

  /** Counts review checkouts, and lets `fail` stand in for Git on one. */
  const watchReviewCheckouts = (
    boards: VibeBoards["Service"],
    fail: (path: string) => { readonly exitCode: number; readonly stderr: string } | null,
  ) => {
    const added: string[] = [];
    const run = boards.git.run;
    const spy = vi.spyOn(boards.git, "run").mockImplementation((cwd, args, options) => {
      const path = args.find((arg) => NodePath.basename(arg).startsWith("vibe-review-"));
      if (args[0] !== "worktree" || args[1] !== "add" || path === undefined)
        return run(cwd, args, options);
      added.push(path);
      const failure = fail(path);
      return failure ? Effect.succeed({ stdout: "", ...failure }) : run(cwd, args, options);
    });
    return { added, spy };
  };

  projectFolderTest(
    "promises room to Builder and review checkouts only while Git writes them",
    ({ world, repo }) => {
      const { restore } = fakeFreeSpace(100 * GIB);
      return Effect.gen(function* () {
        const boards = yield* setUp;
        yield* boards.updateBoard({ projectId, maxConcurrentAgents: 2 });
        const drive = yield* Effect.promise(() => driveOf(repo));
        const promised = () => listSpacePromises(drive)();
        const during: number[] = [];
        const create = boards.git.createWorktree;
        let refuse = true;
        vi.spyOn(boards.git, "createWorktree").mockImplementation((input) =>
          Effect.suspend(() => {
            during.push(promised());
            return create(refuse ? { ...input, startCommit: "0".repeat(40) } : input);
          }),
        );
        watchReviewCheckouts(boards, () => {
          during.push(promised());
          return null;
        });

        const failed = yield* boards.createItem({ projectId, title: "Fails", description: "" });
        yield* (yield* VibeScheduler).drain;
        assert.strictEqual((yield* getItem(failed.itemId)).status, "needs-you");
        assert.strictEqual(promised(), 0);

        refuse = false;
        const item = yield* startItem(world, "Builds");
        assert.ok(item.worktreePath);
        assert.strictEqual(promised(), 0);
        yield* handInAndOpenReview(world, item.itemId);
        assert.strictEqual(promised(), 0);
        assert.lengthOf(during, 3);
        for (const bytes of during) assert.isAbove(bytes, GIB / 4);
      }).pipe(Effect.ensuring(restore));
    },
  );

  projectFolderTest(
    "waits for room another checkout was promised, names it on the card, and starts by itself",
    ({ world, repo }) => {
      const { restore } = fakeFreeSpace(100 * GIB);
      const other = openSpaceClaim();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        yield* boards.updateBoard({ projectId, maxConcurrentAgents: 2 });
        const drive = yield* Effect.promise(() => driveOf(repo));
        const item = yield* startItem(world, "Needs review");

        other.take(drive, 98 * GIB);
        const queued = yield* boards.createItem({ projectId, title: "Queued", description: "" });
        const review = yield* handInAndOpenReview(world, item.itemId);
        for (const itemId of [queued.itemId, item.itemId]) {
          const wait = yield* spaceWaitOf(itemId);
          assert.strictEqual(wait?.promisedBytes, 98 * GIB);
          assert.strictEqual(wait?.freeBytes, 100 * GIB);
          assert.include(wait?.message ?? "", "another checkout that is still being created");
          assert.isNull((yield* getItem(itemId)).attention);
        }
        assert.strictEqual((yield* getItem(queued.itemId)).status, "queued");
        assert.isFalse(world.shells.has(review.reviewerThreadId));

        // The card follows when the other checkout needs less.
        other.take(drive, 96 * GIB);
        yield* scheduler.drain;
        assert.strictEqual((yield* spaceWaitOf(queued.itemId))?.promisedBytes, 96 * GIB);

        other.release();
        for (let poll = 0; poll < 3; poll += 1) yield* scheduler.drain;
        assert.isUndefined(yield* spaceWaitOf(queued.itemId));
        assert.isUndefined(yield* spaceWaitOf(item.itemId));
        assert.ok((yield* getItem(queued.itemId)).worktreePath);
        assert.isTrue(world.shells.has(review.reviewerThreadId));
      }).pipe(Effect.ensuring(Effect.andThen(Effect.sync(other.release), restore)));
    },
  );

  /** What a stopped `git worktree add` leaves: the right commit, few files, Git's own lock. */
  const leavePartialCheckout = (repo: string, path: string, commit: string) => {
    for (const args of [
      ["worktree", "add", "--detach", "--no-checkout", path, commit],
      ["worktree", "lock", "--reason", "initializing", path],
    ]) {
      const result = runGit(repo, args);
      assert.strictEqual(result.exitCode, 0, result.stderr);
    }
  };

  projectFolderTest(
    "tries a review checkout that filled the drive again only after space is freed or its folder changes",
    ({ world, scratch, repo }) => {
      const { drive, restore } = fakeFreeSpace(100 * GIB);
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const item = yield* startItem(world, "Fills the drive");
        assert.ok(item.worktreePath);
        NodeFS.writeFileSync(NodePath.join(item.worktreePath, "app.txt"), "changed");
        const beside = vibeReviewWorktreePath(item.worktreePath, item.itemId)!;
        let full = true;
        // Git's own words for a full drive, which never say that space ran out.
        const { added } = watchReviewCheckouts(boards, (path) => {
          if (!full) return null;
          leavePartialCheckout(repo, path, "main");
          return {
            exitCode: 128,
            stderr:
              "Preparing worktree (detached HEAD 1234567)\n" +
              "error: unable to write file assets/level.bin\n".repeat(20),
          };
        });
        const expectWaiting = (tries: number) =>
          Effect.gen(function* () {
            assert.lengthOf(added, tries);
            assert.isFalse(world.shells.has(review.reviewerThreadId));
            const current = yield* getItem(item.itemId);
            assert.strictEqual(current.status, "reviewing");
            assert.strictEqual(current.activeReviewId, review.reviewId);
            const wait = yield* spaceWaitOf(item.itemId);
            assert.include(wait?.message ?? "", "Waiting for disk space");
            assert.isAbove(wait?.neededBytes ?? 0, wait?.freeBytes ?? Infinity);
            assert.isFalse(NodeFS.existsSync(beside));
            assert.notInclude(runGit(repo, ["worktree", "list"]).stdout, "vibe-review-");
          });

        // Handing in already drains several times.
        const review = yield* handInAndOpenReview(world, item.itemId);
        for (let poll = 0; poll < 3; poll += 1) yield* scheduler.drain;
        yield* expectWaiting(1);

        // Time alone changes nothing, and neither does a little more room.
        yield* TestClock.adjust("11 minutes");
        drive.free += GIB / 2;
        yield* scheduler.drain;
        yield* expectWaiting(1);

        // A refusal by the space check does not forget what happened.
        yield* boards.updateBoard({ projectId, worktreeReserveBytes: 200 * GIB });
        yield* scheduler.drain;
        yield* boards.updateBoard({ projectId, worktreeReserveBytes: null });
        yield* scheduler.drain;
        yield* expectWaiting(1);

        // Freed space allows one more try, which fills the drive again.
        drive.free += GIB;
        for (let poll = 0; poll < 3; poll += 1) yield* scheduler.drain;
        yield* expectWaiting(2);

        full = false;
        const folder = NodePath.join(scratch, "roomy");
        yield* boards.updateBoard({ projectId, worktreesDir: folder });
        for (let poll = 0; poll < 3; poll += 1) yield* scheduler.drain;
        assert.lengthOf(added, 3);
        const reviewPath = world.shells.get(review.reviewerThreadId)?.worktreePath;
        assert.strictEqual(reviewPath, NodePath.join(folder, "acme", NodePath.basename(beside)));
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(reviewPath!, "app.txt"), "utf8"),
          "changed",
        );
        assert.isUndefined(yield* spaceWaitOf(item.itemId));
      }).pipe(Effect.ensuring(restore));
    },
  );

  it("stops a slow review checkout early enough to clean up within its step", () => {
    assert.isBelow(REVIEW_WORKTREE_ADD_TIMEOUT_MS, VIBE_SCHEDULER_STEP_TIMEOUT_MS);
  });

  projectFolderTest(
    "removes the partial copy of a review checkout before anything else is tried",
    ({ world, repo }) => {
      const { restore } = fakeFreeSpace(100 * GIB);
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const item = yield* startItem(world, "Stuck copy");
        assert.ok(item.worktreePath);
        const beside = vibeReviewWorktreePath(item.worktreePath, item.itemId)!;
        let stuck = false;
        const { added, spy } = watchReviewCheckouts(boards, (path) => {
          leavePartialCheckout(repo, path, "main");
          stuck = true;
          return { exitCode: 128, stderr: "error: unable to write file assets/level.bin" };
        });
        const watched = spy.getMockImplementation()!;
        // Without the list, nobody knows whether the owner locked the checkout.
        spy.mockImplementation((cwd, args, options) =>
          stuck && args[0] === "worktree" && args[1] === "list"
            ? Effect.succeed({ exitCode: 128, stdout: "", stderr: "fatal: cannot read" })
            : watched(cwd, args, options),
        );
        const review = yield* handInAndOpenReview(world, item.itemId);
        assert.lengthOf(added, 1);
        assert.isTrue(NodeFS.existsSync(beside));
        assert.isFalse(world.shells.has(review.reviewerThreadId));
        assert.include(
          (yield* spaceWaitOf(item.itemId))?.message ?? "",
          "partial copy is still at",
        );

        stuck = false;
        yield* scheduler.drain;
        assert.isFalse(NodeFS.existsSync(beside));
        assert.lengthOf(added, 1);
        assert.include((yield* spaceWaitOf(item.itemId))?.message ?? "", "Waiting for disk space");
      }).pipe(Effect.ensuring(restore));
    },
  );

  projectFolderTest(
    "tries a review checkout that failed for another reason once, then reviews without one",
    ({ world }) =>
      Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const item = yield* startItem(world, "Broken checkout");
        const { added } = watchReviewCheckouts(boards, () => ({
          exitCode: 128,
          stderr: "fatal: unable to read tree 1234567",
        }));
        const review = yield* handInAndOpenReview(world, item.itemId);
        yield* scheduler.drain;
        assert.lengthOf(added, 1);
        assert.isNotNull(review.promptDispatchedAt);
        assert.isTrue(world.shells.has(review.reviewerThreadId));
        assert.isUndefined(yield* spaceWaitOf(item.itemId));
      }),
  );

  projectFolderTest(
    "never gives the reviewer a checkout that was stopped halfway",
    ({ world, repo }) =>
      Effect.gen(function* () {
        const boards = yield* setUp;
        const item = yield* startItem(world, "Stopped halfway");
        assert.ok(item.worktreePath);
        const beside = vibeReviewWorktreePath(item.worktreePath, item.itemId)!;
        // Nothing changed since the branch point, so the reviewed commit is `main`.
        leavePartialCheckout(repo, beside, "main");
        assert.isFalse(NodeFS.existsSync(NodePath.join(beside, "app.txt")));
        const { added } = watchReviewCheckouts(boards, () => null);
        const review = yield* handInAndOpenReview(world, item.itemId);
        assert.strictEqual(
          review.reviewedCommit,
          runGit(repo, ["rev-parse", "main"]).stdout.trim(),
        );
        assert.strictEqual(world.shells.get(review.reviewerThreadId)?.worktreePath, beside);
        assert.isTrue(NodeFS.existsSync(NodePath.join(beside, "app.txt")));
        assert.lengthOf(added, 1);
        assert.notInclude(runGit(repo, ["worktree", "list", "--porcelain"]).stdout, "locked");
      }),
  );

  projectFolderTest(
    "puts a review in the backup folder by the same headroom rule as a new Builder worktree",
    ({ world, worktreesDir, backupWorktreesDir }) => {
      const { restore } = fakeFreeSpace(100 * GIB);
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const item = yield* startItem(world, "Low headroom");
        assert.ok(item.worktreePath);
        assert.strictEqual(
          NodePath.dirname(item.worktreePath),
          NodePath.join(worktreesDir, "acme"),
        );
        // Still fits next to the Builder, but leaves less than 2.5 times the reserve.
        yield* boards.updateBoard({
          projectId,
          worktreeReserveBytes: 60 * GIB,
          maxConcurrentAgents: 2,
        });
        const review = yield* handInAndOpenReview(world, item.itemId);
        const reviewPath = world.shells.get(review.reviewerThreadId)?.worktreePath;
        assert.ok(reviewPath);
        assert.strictEqual(NodePath.dirname(reviewPath), NodePath.join(backupWorktreesDir, "acme"));
        // A Builder that starts now goes to the same folder.
        const next = yield* startItem(world, "Next Builder");
        assert.strictEqual(NodePath.dirname(next.worktreePath!), NodePath.dirname(reviewPath));
      }).pipe(Effect.ensuring(restore));
    },
    { backup: true },
  );

  /** The folder a worktree of the test repository is in. */
  const folderOf = (path: string | null | undefined) => {
    assert.ok(path);
    return NodePath.dirname(NodePath.dirname(path));
  };

  projectFolderTest(
    "uses the owner's free-space number for Builder and review checkouts alike",
    ({ world, worktreesDir, backupWorktreesDir, settings }) => {
      const { restore } = fakeFreeSpace(100 * GIB);
      return Effect.gen(function* () {
        const boards = yield* setUp;
        yield* boards.updateBoard({ projectId, maxConcurrentAgents: 2 });
        settings.backupWorktreesBelowGb = 101;
        const first = yield* startItem(world, "Below the number");
        assert.strictEqual(folderOf(first.worktreePath), backupWorktreesDir);

        // Lowering it moves nothing. Only what is created next follows it.
        settings.backupWorktreesBelowGb = 100;
        const review = yield* handInAndOpenReview(world, first.itemId);
        assert.strictEqual(
          folderOf(world.shells.get(review.reviewerThreadId)?.worktreePath),
          worktreesDir,
        );
        assert.strictEqual((yield* getItem(first.itemId)).worktreePath, first.worktreePath);
        const second = yield* startItem(world, "Enough space");
        assert.strictEqual(folderOf(second.worktreePath), worktreesDir);

        settings.backupWorktreesBelowGb = 101;
        const secondReview = yield* handInAndOpenReview(world, second.itemId);
        assert.strictEqual(
          folderOf(world.shells.get(secondReview.reviewerThreadId)?.worktreePath),
          backupWorktreesDir,
        );
      }).pipe(Effect.ensuring(restore));
    },
    { backup: true },
  );

  projectFolderTest(
    "names the other checkout on the card when it is in the way on the backup drive",
    ({ backupWorktreesDir }) => {
      const free = { here: 4 * GIB, backup: 100 * GIB };
      const { drive, restore } = fakeBackupDrive(backupWorktreesDir, free);
      const other = openSpaceClaim();
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        other.take(drive, 98 * GIB);
        const { itemId } = yield* boards.createItem({
          projectId,
          title: "Queued",
          description: "",
        });
        for (const here of [4 * GIB, 5.1 * GIB]) {
          free.here = here;
          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(itemId)).status, "queued");
          const wait = yield* spaceWaitOf(itemId);
          assert.strictEqual(wait?.promisedBytes, 98 * GIB);
          assert.strictEqual(wait?.freeBytes, 100 * GIB);
          assert.include(wait?.message ?? "", "another checkout that is still being created");
        }

        other.release();
        yield* scheduler.drain;
        assert.isUndefined(yield* spaceWaitOf(itemId));
        assert.strictEqual(folderOf((yield* getItem(itemId)).worktreePath), backupWorktreesDir);
      }).pipe(Effect.ensuring(Effect.andThen(Effect.sync(other.release), restore)));
    },
    { backup: true },
  );

  projectFolderTest(
    "leaves a worktree where it is when the backup is switched off, and still cleans it up",
    ({ world, worktreesDir, backupWorktreesDir, settings }) => {
      const { restore } = fakeFreeSpace(20 * GIB);
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const item = yield* startItem(world, "On the backup");
        assert.ok(item.worktreePath);
        assert.strictEqual(folderOf(item.worktreePath), backupWorktreesDir);
        NodeFS.writeFileSync(NodePath.join(item.worktreePath, "app.txt"), "changed");

        settings.backupWorktreesEnabled = false;
        assert.include(yield* boards.loadManagedWorktreesDirs, backupWorktreesDir);
        const review = yield* handInAndOpenReview(world, item.itemId);
        assert.strictEqual((yield* getItem(item.itemId)).worktreePath, item.worktreePath);
        assert.strictEqual(
          folderOf(world.shells.get(review.reviewerThreadId)?.worktreePath),
          worktreesDir,
        );
        yield* gradeAndSettle(world, review, passingGrades);
        yield* drainSettled;
        assert.strictEqual((yield* getItem(item.itemId)).status, "done");
        assert.isFalse(NodeFS.existsSync(item.worktreePath));
      }).pipe(Effect.ensuring(restore));
    },
    { backup: true },
  );

  projectFolderTest(
    "keeps a board that opted out on this computer's drive",
    ({ world, worktreesDir, backupWorktreesDir }) => {
      const { restore } = fakeFreeSpace(20 * GIB);
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const out = yield* boards.updateBoard({
          projectId,
          useBackupWorktrees: false,
          maxConcurrentAgents: 2,
        });
        assert.isFalse(out.board.useBackupWorktrees);
        const item = yield* startItem(world, "Opted out");
        assert.strictEqual(folderOf(item.worktreePath), worktreesDir);
        const review = yield* handInAndOpenReview(world, item.itemId);
        assert.strictEqual(
          folderOf(world.shells.get(review.reviewerThreadId)?.worktreePath),
          worktreesDir,
        );

        // Without the backup, a checkout that doesn't fit waits for space.
        yield* boards.updateBoard({ projectId, worktreeReserveBytes: 30 * GIB });
        const next = yield* boards.createItem({ projectId, title: "Next", description: "" });
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(next.itemId)).status, "queued");
        assert.isDefined(yield* spaceWaitOf(next.itemId));
        assert.isFalse(NodeFS.existsSync(backupWorktreesDir));

        yield* boards.updateBoard({
          projectId,
          useBackupWorktrees: true,
          worktreeReserveBytes: null,
        });
        yield* scheduler.drain;
        assert.strictEqual(
          folderOf((yield* getItem(next.itemId)).worktreePath),
          backupWorktreesDir,
        );
      }).pipe(Effect.ensuring(restore));
    },
    { backup: true },
  );

  projectFolderTest(
    "remembers an earlier backup folder until its last worktree is gone",
    ({ world, scratch, backupWorktreesDir, settings }) => {
      const { restore } = fakeFreeSpace(20 * GIB);
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const store = yield* VibeStore;
        yield* boards.updateBoard({ projectId, maxConcurrentAgents: 2 });
        const item = yield* startItem(world, "In the old folder");
        assert.ok(item.worktreePath);
        assert.strictEqual(folderOf(item.worktreePath), backupWorktreesDir);
        NodeFS.writeFileSync(NodePath.join(item.worktreePath, "app.txt"), "changed");

        const next = NodePath.join(scratch, "next-backup");
        settings.backupWorktreesDir = next;
        const second = yield* startItem(world, "In the new folder");
        assert.strictEqual(folderOf(second.worktreePath), next);
        const both = [backupWorktreesDir, next];
        assert.includeMembers([...(yield* boards.loadManagedWorktreesDirs)], both);
        yield* boards.retireDoneWorktrees();
        assert.sameMembers([...(yield* store.listBackupWorktreesDirs())], both);
        assert.isTrue(NodeFS.existsSync(item.worktreePath));

        const review = yield* handInAndOpenReview(world, item.itemId);
        yield* gradeAndSettle(world, review, passingGrades);
        yield* drainSettled;
        assert.strictEqual((yield* getItem(item.itemId)).status, "done");
        assert.isFalse(NodeFS.existsSync(item.worktreePath));

        // A drive that is away keeps its record until it is back.
        const away = NodePath.join(scratch, "away");
        NodeFS.renameSync(backupWorktreesDir, away);
        yield* boards.retireDoneWorktrees();
        assert.sameMembers([...(yield* store.listBackupWorktreesDirs())], both);
        assert.isFalse(NodeFS.existsSync(backupWorktreesDir));

        NodeFS.renameSync(away, backupWorktreesDir);
        // So does one that holds a checkout nothing else knows about.
        const unknown = NodePath.join(backupWorktreesDir, "other", "vibe-lost-1a2b3c4d");
        NodeFS.mkdirSync(unknown, { recursive: true });
        yield* boards.retireDoneWorktrees();
        assert.sameMembers([...(yield* store.listBackupWorktreesDirs())], both);

        NodeFS.rmdirSync(unknown);
        yield* boards.retireDoneWorktrees();
        assert.deepStrictEqual([...(yield* store.listBackupWorktreesDirs())], [next]);
        assert.notInclude(yield* boards.loadManagedWorktreesDirs, backupWorktreesDir);
        // The folder itself is the owner's, so it stays.
        assert.isTrue(NodeFS.existsSync(backupWorktreesDir));
      }).pipe(Effect.ensuring(restore));
    },
    { backup: true },
  );

  projectFolderTest(
    "records the configured folder for worktrees from before folders were recorded",
    ({ backupWorktreesDir, settings }) =>
      Effect.gen(function* () {
        const boards = yield* setUp;
        // The drive can be away at that moment, and the backup switched off.
        settings.backupWorktreesEnabled = false;
        yield* boards.rememberConfiguredBackupWorktreesDir;
        settings.backupWorktreesDir = "";
        assert.include(yield* boards.loadManagedWorktreesDirs, backupWorktreesDir);
        yield* boards.retireDoneWorktrees();
        assert.include(yield* boards.loadManagedWorktreesDirs, backupWorktreesDir);
        assert.isFalse(NodeFS.existsSync(backupWorktreesDir));
      }),
    { backup: true },
  );

  projectFolderTest(
    "waits instead of using the backup when it cannot be recorded",
    ({ backupWorktreesDir }) => {
      const { restore } = fakeFreeSpace(20 * GIB);
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`ALTER TABLE vibe_backup_worktree_folders RENAME TO away`;
        const item = yield* boards.createItem({ projectId, title: "Unsaved", description: "" });
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(item.itemId)).status, "queued");
        assert.isFalse(NodeFS.existsSync(NodePath.join(backupWorktreesDir, "acme")));

        yield* sql`ALTER TABLE away RENAME TO vibe_backup_worktree_folders`;
        yield* scheduler.drain;
        assert.strictEqual(
          folderOf((yield* getItem(item.itemId)).worktreePath),
          backupWorktreesDir,
        );
      }).pipe(Effect.ensuring(restore));
    },
    { backup: true },
  );

  projectFolderTest(
    "maintenance clears interrupted review registrations and measures parked worktrees",
    ({ world, repo, worktreesDir }) =>
      Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        yield* boards.updateBoard({ projectId, maxConcurrentAgents: 2 });
        const parked = yield* startItem(world, "Parked");
        const lost = yield* startItem(world, "Lost");
        assert.ok(parked.worktreePath && lost.worktreePath);
        for (const { itemId } of [parked, lost]) yield* needsYou(itemId, { attention: null });
        NodeFS.rmSync(lost.worktreePath, { recursive: true });
        const git = (cwd: string, ...args: string[]) => {
          const result = runGit(cwd, args);
          assert.strictEqual(result.exitCode, 0, result.stderr);
          return result.stdout;
        };
        const addReview = (name: string, reason: string) => {
          const path = NodePath.join(worktreesDir, "acme", name);
          git(repo, "worktree", "add", "--detach", path, "main");
          git(repo, "worktree", "lock", "--reason", reason, path);
          NodeFS.rmSync(path, { recursive: true });
        };
        addReview("vibe-review-aaaaaaaa", "initializing");
        addReview("vibe-review-bbbbbbbb", "on my other drive");
        const sizeOf = (itemId: VibeItemId) =>
          Effect.map(
            boards.snapshot(projectId),
            ({ items }) => items.find((item) => item.itemId === itemId)?.worktreeBytes,
          );
        assert.isUndefined(yield* sizeOf(parked.itemId));

        yield* scheduler.runStorageMaintenance;
        const registered = git(repo, "worktree", "list");
        assert.notInclude(registered, "vibe-review-aaaaaaaa");
        assert.include(registered, "vibe-review-bbbbbbbb");
        assert.include(registered, NodePath.basename(lost.worktreePath));
        assert.isAbove((yield* sizeOf(parked.itemId)) ?? 0, 0);
        assert.isUndefined(yield* sizeOf(lost.itemId));

        // One that could not be measured is tried again soon, not hours later.
        NodeFS.mkdirSync(lost.worktreePath);
        NodeFS.writeFileSync(NodePath.join(lost.worktreePath, "app.txt"), "back");
        yield* TestClock.adjust("16 minutes");
        yield* scheduler.runStorageMaintenance;
        assert.isAbove((yield* sizeOf(lost.itemId)) ?? 0, 0);
      }),
  );

  /** Saves finished tickets with real checkouts, as landing leaves them. */
  const makeFinisher = (repo: string, worktreesDir: string) =>
    Effect.gen(function* () {
      const boards = yield* VibeBoards;
      const store = yield* VibeStore;
      const git = (cwd: string, ...args: string[]) => {
        const result = runGit(cwd, args);
        assert.strictEqual(result.exitCode, 0, result.stderr);
        return result.stdout.trim();
      };
      const finish = (
        name: string,
        prepare: (worktree: string) => void = () => undefined,
        fields: Partial<VibeItemRecord> = {},
      ) =>
        Effect.gen(function* () {
          const { itemId } = yield* boards.createItem({ projectId, title: name, description: "" });
          const worktreePath = NodePath.join(worktreesDir, "acme", `vibe-${name}`);
          git(repo, "worktree", "add", "-b", `vibe/${name}`, worktreePath, "main");
          prepare(worktreePath);
          yield* store.saveItem({
            ...Option.getOrThrow(yield* store.getItem(itemId)),
            status: "done",
            workspaceKind: "worktree",
            repositoryRoot: repo,
            branch: `vibe/${name}`,
            baseBranch: "main",
            worktreePath,
            mergedCommit: git(repo, "rev-parse", "main"),
            completedAt: DateTime.formatIso(yield* DateTime.now),
            ...fields,
          });
          return { itemId, worktreePath };
        });
      const deploy = (itemId: VibeItemId, deployStatus: "running" | "failed") =>
        Effect.gen(function* () {
          const releaseId = VibeReleaseId.make(`release-${itemId}`);
          const now = DateTime.formatIso(yield* DateTime.now);
          yield* store.insertRelease({
            ...makeInitialReleaseRecord({
              releaseId,
              projectId,
              baseBranch: "main",
              workspaceRoot: repo,
              releaseVersion: "v1.0.0",
              status: "shipped",
              autoApproved: true,
              itemIds: [itemId],
              itemTitles: ["Shipped"],
              landedCommits: [git(repo, "rev-parse", "main")],
              createdAt: now,
              shippedAt: now,
            }),
            deployStatus,
          });
          if (deployStatus === "failed") yield* store.saveDeployHold(releaseId, itemId);
        });
      const hideEdits = (worktree: string) =>
        git(worktree, "update-index", "--skip-worktree", "app.txt");
      const total = Effect.map(
        boards.snapshot(projectId),
        (snapshot) => snapshot.finishedWorktrees,
      );
      return { git, finish, deploy, hideEdits, total };
    });

  projectFolderTest(
    "says how much finished tickets' worktrees use while space is short, and stops by itself",
    ({ repo, worktreesDir }) => {
      const { drive, restore } = fakeFreeSpace(100 * GIB);
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const { finish, deploy, hideEdits, total } = yield* makeFinisher(repo, worktreesDir);
        const flagged = yield* finish("flagged", hideEdits);
        const deploying = yield* finish("deploying");
        yield* deploy(deploying.itemId, "running");
        yield* finish("clean");
        yield* finish("reopened", hideEdits, { status: "needs-you", completedAt: null });

        // Quiet with room to spare. The clean checkout goes as it always did.
        yield* scheduler.runStorageMaintenance;
        assert.isUndefined(yield* total);
        assert.deepStrictEqual(NodeFS.readdirSync(NodePath.join(worktreesDir, "acme")).sort(), [
          "vibe-deploying",
          "vibe-flagged",
          "vibe-reopened",
        ]);

        // Short, but both only just finished.
        drive.free = 13 * GIB;
        yield* boards.checkFinishedWorktrees;
        assert.isUndefined(yield* total);

        yield* TestClock.adjust("6 minutes");
        yield* boards.checkFinishedWorktrees;
        const { items } = yield* boards.snapshot(projectId);
        const byId = (itemId: VibeItemId) => items.find((item) => item.itemId === itemId);
        const sizes = [flagged, deploying].map(({ itemId }) => byId(itemId)?.worktreeBytes ?? 0);
        const privates = [flagged, deploying].map(
          ({ itemId }) => byId(itemId)?.worktreePrivateBytes,
        );
        const expectedPrivate = (values: ReadonlyArray<number | undefined>) =>
          values.some((value) => value !== undefined)
            ? { privateBytes: values.reduce<number>((sum, value) => sum + (value ?? 0), 0) }
            : {};
        assert.isAbove(Math.min(...sizes), 0);
        assert.deepStrictEqual(yield* total, {
          count: 2,
          bytes: sizes[0]! + sizes[1]!,
          ...expectedPrivate(privates),
          unmeasured: 0,
        });

        // A little room doesn't blink the line away, and enough of it does.
        drive.free = 21 * GIB;
        yield* boards.checkFinishedWorktrees;
        assert.strictEqual((yield* total)?.count, 2);
        drive.free = 22 * GIB;
        yield* boards.checkFinishedWorktrees;
        assert.isUndefined(yield* total);
        drive.free = 21 * GIB;
        yield* boards.checkFinishedWorktrees;
        assert.isUndefined(yield* total);

        // One folder gone, then the other.
        drive.free = 13 * GIB;
        yield* boards.checkFinishedWorktrees;
        NodeFS.rmSync(deploying.worktreePath, { recursive: true });
        yield* boards.checkFinishedWorktrees;
        assert.deepStrictEqual(yield* total, {
          count: 1,
          bytes: sizes[0]!,
          ...expectedPrivate([privates[0]]),
          unmeasured: 0,
        });
        const dry = yield* boards.cleanupStorage({ projectId, dryRun: true });
        const discarded = yield* boards.cleanupStorage({
          projectId,
          forceRemoveItemIds: [flagged.itemId],
          discardTokens: dry.keptDetails?.flatMap((entry) => entry.discardToken ?? []) ?? [],
        });
        assert.strictEqual(discarded.removedWorktrees, 1);
        // Without waiting for the next check.
        assert.isUndefined(yield* total);
      }).pipe(Effect.ensuring(restore));
    },
  );

  projectFolderTest(
    "gives the cause for every finished worktree that stays",
    ({ repo, worktreesDir }) => {
      const { restore } = fakeFreeSpace(13 * GIB);
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const sql = yield* SqlClient.SqlClient;
        const { git, finish, deploy, hideEdits, total } = yield* makeFinisher(repo, worktreesDir);
        const write = (file: string) => (worktree: string) =>
          NodeFS.writeFileSync(NodePath.join(worktree, file), "local\n");
        const openChat = (id: string, title: string, worktreePath: string) =>
          sql`INSERT INTO projection_threads(thread_id,project_id,title,worktree_path,created_at,updated_at)
            VALUES (${id},${projectId},${title},${worktreePath},'2026-12-10T11:00:00.000Z','2026-12-10T11:00:00.000Z')`;

        yield* finish("flagged", hideEdits);
        yield* finish("private", write(".env"));
        yield* finish("late-commit", (worktree) => {
          write("late.txt")(worktree);
          git(worktree, "add", "--all");
          git(worktree, "commit", "--message", "After landing");
        });
        yield* finish("edited", write("app.txt"), { mergedCommit: null });
        const kept = yield* finish("kept");
        const keptDeploying = yield* finish("kept-deploying");
        for (const { itemId } of [kept, keptDeploying])
          yield* boards.setWorktreeRetention({ projectId, itemId, keep: true });
        yield* deploy(keptDeploying.itemId, "running");
        yield* deploy((yield* finish("deploying")).itemId, "running");
        yield* deploy((yield* finish("deploy-failed")).itemId, "failed");
        const inChat = yield* finish("in-chat");
        yield* openChat("mine", "Poke at the result", NodePath.join(inChat.worktreePath, "sub"));
        const helped = yield* finish("helped");
        yield* openChat(`vibe-item:${helped.itemId}`, "Builder", helped.worktreePath);
        const cleared = yield* finish("cleared", write(".env"));
        yield* boards.deleteItem(cleared.itemId);
        yield* finish("clean");

        const { keptDetails = [], usage = [] } = yield* boards.cleanupStorage({
          projectId,
          dryRun: true,
          measureUsage: true,
        });
        const details = new Map(keptDetails.map((entry) => [entry.worktreePath, entry]));
        const causes = Object.fromEntries(
          usage.map((row) => [
            NodePath.basename(row.worktreePath).replace("vibe-", ""),
            details.get(row.worktreePath)?.cause ?? row.cause ?? null,
          ]),
        );
        assert.deepStrictEqual(causes, {
          flagged: "git-flags",
          private: "sensitive-files",
          "late-commit": "unlanded-commits",
          edited: "no-merge-record",
          kept: "keep-worktree",
          "kept-deploying": "keep-worktree",
          deploying: "deploy",
          "deploy-failed": "failed-deploy",
          "in-chat": "chat",
          helped: "helper-chat",
          cleared: "sensitive-files",
          clean: null,
        });
        assert.deepStrictEqual(
          usage.flatMap((row) => row.chatTitle ?? []),
          ["Poke at the result"],
        );

        // All of them take up room, whatever keeps them. Nothing is measured yet.
        yield* TestClock.adjust("6 minutes");
        yield* boards.checkFinishedWorktrees;
        assert.strictEqual((yield* total)?.count, 12);
      }).pipe(Effect.ensuring(restore));
    },
  );

  projectFolderTest(
    "asks for the owner when a finished ticket's own chat won't close by itself",
    ({ world, repo, worktreesDir }) =>
      Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        const sql = yield* SqlClient.SqlClient;
        const { finish } = yield* makeFinisher(repo, worktreesDir);
        const withChat = (name: string, role: "Builder" | "Reviewer" = "Builder") =>
          Effect.gen(function* () {
            const { itemId, worktreePath } = yield* finish(name);
            const createdAt = DateTime.formatIso(yield* DateTime.now);
            const threadId = ThreadId.make(
              role === "Builder" ? `vibe-item:${itemId}` : `vibe-review:${itemId}:1`,
            );
            const item = Option.getOrThrow(yield* store.getItem(itemId));
            if (role === "Builder") yield* store.saveItem({ ...item, workerThreadId: threadId });
            else
              yield* store.insertReview({
                reviewId: VibeReviewId.make(`review-${itemId}`),
                itemId,
                round: 1,
                status: "passed",
                reviewerThreadId: threadId,
                promptMessageId: MessageId.make(`review-${itemId}`),
                promptDispatchedAt: createdAt,
                promptAttempts: 1,
                nudgedAt: null,
                targetGrade: "A",
                grades: [],
                summary: "Fine.",
                reviewedCommit: null,
                workspaceFingerprint: null,
                evidence: null,
                createdAt,
                completedAt: createdAt,
              });
            yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,worktree_path,created_at,updated_at)
              VALUES (${threadId},${projectId},${`${role} of ${name}`},${worktreePath},${createdAt},${createdAt})`;
            world.shells.set(threadId, {
              id: threadId,
              projectId,
              isSideChat: false,
              archivedAt: null,
              session: null,
              hasPendingApprovals: false,
              hasPendingUserInput: false,
              settledOverride: null,
              settledAt: null,
            } as unknown as OrchestrationThreadShell);
            return { threadId, worktreePath };
          });
        const held = (path: string) =>
          Effect.map(
            boards.cleanupStorage({ projectId, dryRun: true, measureUsage: true }),
            ({ usage = [] }) => {
              const row = usage.find(({ worktreePath }) => worktreePath === path);
              return [row?.cause, row?.chatTitle];
            },
          );
        const setSession = (threadId: ThreadId, status: string) =>
          sql`INSERT INTO projection_thread_sessions(thread_id,status,updated_at)
            VALUES (${threadId},${status},'2026-12-10T11:00:00.000Z')
            ON CONFLICT(thread_id) DO UPDATE SET status = excluded.status`;

        const reopened = yield* withChat("reopened");
        const asking = yield* withChat("asking", "Reviewer");
        const approving = yield* withChat("approving");
        const running = yield* withChat("running");
        yield* sql`UPDATE projection_threads SET pending_user_input_count=1 WHERE thread_id=${asking.threadId}`;
        yield* sql`UPDATE vibe_reviews SET question_left_open_at='2026-12-10T11:00:00.000Z' WHERE reviewer_thread_id=${asking.threadId}`;
        world.shells.set(asking.threadId, {
          ...world.shells.get(asking.threadId)!,
          hasPendingUserInput: true,
        });
        yield* sql`UPDATE projection_threads SET pending_approval_count=1 WHERE thread_id=${approving.threadId}`;
        world.shells.set(approving.threadId, {
          ...world.shells.get(approving.threadId)!,
          hasPendingApprovals: true,
        });
        yield* setSession(running.threadId, "running");

        // It just finished, so its idle chat is about to be settled.
        assert.deepStrictEqual(yield* held(reopened.worktreePath), ["helper-chat", undefined]);
        assert.deepStrictEqual(yield* held(asking.worktreePath), ["chat", "Reviewer of asking"]);
        assert.deepStrictEqual(yield* held(approving.worktreePath), [
          "chat",
          "Builder of approving",
        ]);

        yield* scheduler.drain;
        const settled = () =>
          world.commands.flatMap((command) =>
            command.type === "thread.settle" ? [command.threadId] : [],
          );
        assert.include(settled(), reopened.threadId);
        assert.notInclude(settled(), asking.threadId);
        // The owner writes to it again, which is what unsettles a chat.
        yield* sql`UPDATE projection_threads SET settled_override=NULL,settled_at=NULL WHERE thread_id=${reopened.threadId}`;
        const before = settled().length;
        for (let round = 0; round < 6; round++) {
          yield* TestClock.adjust("4 hours");
          yield* scheduler.drain;
          yield* scheduler.runStorageMaintenance;
        }
        assert.lengthOf(settled(), before);
        for (const { worktreePath } of [reopened, asking, approving])
          assert.isTrue(NodeFS.existsSync(worktreePath));
        assert.deepStrictEqual(yield* held(asking.worktreePath), ["chat", "Reviewer of asking"]);
        assert.deepStrictEqual(yield* held(reopened.worktreePath), ["chat", "Builder of reopened"]);
        assert.deepStrictEqual(yield* held(approving.worktreePath), [
          "chat",
          "Builder of approving",
        ]);
        // A long last turn still ends by itself, unless it waits for an answer.
        assert.deepStrictEqual(yield* held(running.worktreePath), ["helper-chat", undefined]);
        yield* sql`UPDATE projection_threads SET pending_approval_count=1 WHERE thread_id=${running.threadId}`;
        assert.deepStrictEqual(yield* held(running.worktreePath), ["chat", "Builder of running"]);
      }),
  );

  projectFolderTest(
    "lets go of a finished ticket's failed deploy when the ticket is deleted, not on a retry",
    ({ repo, worktreesDir }) =>
      Effect.gen(function* () {
        const boards = yield* setUp;
        const store = yield* VibeStore;
        const { finish, deploy } = yield* makeFinisher(repo, worktreesDir);
        const { itemId, worktreePath } = yield* finish("held", undefined, {
          deployRecovery: {
            releaseId: VibeReleaseId.make("release-held"),
            targetBranch: "main",
            deployThreadId: null,
            failedAt: DateTime.formatIso(yield* DateTime.now),
            manual: false,
          },
        });
        yield* deploy(itemId, "failed");
        const cause = Effect.map(
          boards.cleanupStorage({ projectId, dryRun: true, measureUsage: true }),
          ({ usage }) => usage?.find((row) => row.worktreePath === worktreePath)?.cause,
        );
        assert.strictEqual(yield* cause, "failed-deploy");
        // What the ticket's Abandon deploy action is shown for.
        assert.deepStrictEqual((yield* boards.snapshot(projectId)).deployHolds, []);

        const releaseId = VibeReleaseId.make(`release-${itemId}`);
        const retryThread = ThreadId.make("vibe-deploy:retry");
        yield* store.saveRelease({
          ...Option.getOrThrow(yield* store.getRelease(releaseId)),
          deployStatus: "running",
          deployThreadId: retryThread,
        });
        assert.strictEqual(yield* cause, "deploy");
        yield* boards.submitDeployResult({
          threadId: retryThread,
          status: "succeeded",
          summary: "Done",
        });
        assert.strictEqual(
          Option.getOrThrow(yield* store.getRelease(releaseId)).deployStatus,
          "succeeded",
        );
        assert.strictEqual(yield* cause, "failed-deploy");

        yield* boards.cleanupStorage(projectId);
        assert.isTrue(NodeFS.existsSync(worktreePath));
        yield* boards.deleteItem(itemId);
        yield* boards.cleanupStorage(projectId);
        assert.isFalse(NodeFS.existsSync(worktreePath));
      }),
  );

  projectFolderTest(
    "counts the backup drive for a ticket that waits for space on both",
    ({ repo, backupWorktreesDir, settings }) => {
      const { restore, putOnOwnDrive } = fakeFreeSpace(60 * GIB);
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const { finish, hideEdits, total } = yield* makeFinisher(repo, backupWorktreesDir);
        putOnOwnDrive(backupWorktreesDir);
        yield* finish("flagged", hideEdits);
        yield* TestClock.adjust("6 minutes");
        yield* boards.updateBoard({ projectId, worktreeReserveBytes: 100 * GIB });
        const next = yield* boards.createItem({ projectId, title: "Next", description: "" });
        yield* scheduler.drain;
        yield* boards.checkFinishedWorktrees;
        assert.strictEqual((yield* total)?.count, 1);
        assert.strictEqual((yield* spaceWaitOf(next.itemId))?.finishedWorktrees?.count, 1);
        settings.backupWorktreesEnabled = false;
        yield* boards.checkFinishedWorktrees;
        assert.isUndefined(yield* total);
      }).pipe(Effect.ensuring(restore));
    },
    { backup: true },
  );

  /** Two tickets that merge together, stopped short of the last review's verdict. */
  const openGroupedReviews = Effect.fn("test.openGroupedReviews")(function* (
    world: World,
    write: (worktree: string, name: string) => void = (worktree, name) =>
      NodeFS.writeFileSync(NodePath.join(worktree, `${name}.txt`), "Acme\n"),
  ) {
    const boards = yield* setUp;
    const store = yield* VibeStore;
    yield* boards.updateBoard({
      projectId,
      maxConcurrentAgents: 2,
      releaseApproval: "auto",
      autoReleaseReview: true,
    });
    const lead = yield* startItem(world, "Add shared schema");
    yield* TestClock.adjust("1 second");
    const other = yield* startItem(world, "Show the new field");
    yield* boards.setMergeGroup(
      { itemId: lead.itemId, itemIds: [other.itemId], reason: "only good together" },
      { kind: "owner" },
    );
    for (const [item, name] of [
      [lead, "schema"],
      [other, "field"],
    ] as const) {
      assert.ok(item.worktreePath);
      write(item.worktreePath, name);
    }
    yield* gradeAndSettle(world, yield* handInAndOpenReview(world, lead.itemId), passingGrades);
    const last = yield* handInAndOpenReview(world, other.itemId);
    const leadNow = getItem(lead.itemId);
    const noteCount = Effect.map(store.listItemNotes(lead.itemId, 200), (notes) => notes.length);
    return {
      boards,
      store,
      otherId: other.itemId,
      leadNow,
      /** The last ticket passes, so the group's merge starts. */
      passLast: gradeAndSettle(world, last, passingGrades),
      candidate: Effect.map(
        store.listMergeGroups(projectId),
        (groups) => groups[0]?.candidate ?? null,
      ),
      /** The lead stopped for space, and stays that way however often it is looked at. */
      expectStaysStopped: Effect.gen(function* () {
        const scheduler = yield* VibeScheduler;
        const stopped = yield* leadNow;
        assert.strictEqual(stopped.status, "needs-you");
        assert.strictEqual(stopped.attention?.kind, "low-disk");
        assert.strictEqual(stopped.attention?.resumeStatus, "merging");
        const notes = yield* noteCount;
        const { records, traced } = yield* recordServerTrace;
        for (let poll = 0; poll < 6; poll += 1) {
          yield* TestClock.adjust("3 minutes");
          yield* traced(scheduler.drain);
        }
        // Looking for room again is routine, so it does not fill the trace log.
        assert.notInclude(
          records.map(({ name }) => name),
          "VibeScheduler.groupMergeRoom",
        );
        assert.deepStrictEqual((yield* leadNow).attention, stopped.attention);
        assert.strictEqual(yield* noteCount, notes);
      }),
    };
  });

  for (const [name, here] of [
    ["below the reserve", 4 * GIB],
    ["just above the reserve", 5.1 * GIB],
  ] as const)
    projectFolderTest(
      `a merge group stopped for space goes on once the backup drive has room, with the default drive ${name}`,
      ({ world, backupWorktreesDir }) => {
        const free = { here: 100 * GIB, backup: 100 * GIB };
        const { restore } = fakeBackupDrive(backupWorktreesDir, free);
        return Effect.gen(function* () {
          const scheduler = yield* VibeScheduler;
          const group = yield* openGroupedReviews(world);
          free.here = here;
          free.backup = GIB;
          yield* group.passLast;
          // Stops, and is sized for the first time.
          for (let poll = 0; poll < 2; poll += 1) yield* scheduler.drain;
          const git = vi.spyOn(group.boards.git, "run");
          yield* group.expectStaysStopped;
          // Nothing moved, so the tickets are not merged together again to size the checkout.
          assert.lengthOf(
            git.mock.calls.filter(([, args]) => args[0] === "merge-tree"),
            0,
          );
          git.mockRestore();
          assert.isNull(yield* group.candidate);

          free.backup = 100 * GIB;
          for (let poll = 0; poll < 3; poll += 1) yield* scheduler.drain;
          const lead = yield* group.leadNow;
          assert.strictEqual(lead.status, "merging");
          assert.isNull(lead.attention);
          assert.ok(lead.releaseThreadId);
          const candidate = yield* group.candidate;
          assert.strictEqual(folderOf(candidate?.checkout), backupWorktreesDir);
          for (const file of ["schema.txt", "field.txt"])
            assert.isTrue(NodeFS.existsSync(NodePath.join(candidate!.checkout, file)));
        }).pipe(Effect.ensuring(restore));
      },
      { backup: true },
    );

  projectFolderTest(
    "a merge group stopped for space waits for room for all its tickets' files together",
    ({ world, backupWorktreesDir }) => {
      const free = { here: 100 * GIB, backup: 100 * GIB };
      const { restore } = fakeBackupDrive(backupWorktreesDir, free);
      const MIB = 1024 ** 2;
      return Effect.gen(function* () {
        const scheduler = yield* VibeScheduler;
        const group = yield* openGroupedReviews(world, (worktree, name) =>
          NodeFS.writeFileSync(NodePath.join(worktree, `${name}.bin`), name[0]!.repeat(4 * MIB)),
        );
        // Room for either ticket's 4 MiB beside the reserve and the buffer, not for both.
        free.here = 5 * GIB + (256 + 6) * MIB;
        free.backup = GIB;
        yield* group.passLast;
        yield* scheduler.drain;
        yield* group.expectStaysStopped;

        free.here += 4 * MIB;
        for (let poll = 0; poll < 3; poll += 1) yield* scheduler.drain;
        assert.strictEqual((yield* group.leadNow).status, "merging");
        const candidate = yield* group.candidate;
        assert.ok(candidate);
        assert.notStrictEqual(folderOf(candidate.checkout), backupWorktreesDir);
      }).pipe(Effect.ensuring(restore));
    },
    { backup: true },
  );

  projectFolderTest(
    "a merge group whose checkout fills a drive that had room is not tried again on every pass",
    ({ world, backupWorktreesDir }) => {
      const free = { here: 100 * GIB, backup: 100 * GIB };
      const { restore } = fakeBackupDrive(backupWorktreesDir, free);
      return Effect.gen(function* () {
        const scheduler = yield* VibeScheduler;
        const group = yield* openGroupedReviews(world);
        const { added } = watchReviewCheckouts(group.boards, () => ({
          exitCode: 128,
          stderr: "error: unable to write file assets/level.bin",
        }));
        const expectTries = (tries: number) =>
          Effect.gen(function* () {
            for (let poll = 0; poll < 4; poll += 1) yield* scheduler.drain;
            assert.lengthOf(added, tries);
            assert.strictEqual((yield* group.leadNow).attention?.kind, "low-disk");
          });
        free.here = 4 * GIB;
        free.backup = 50 * GIB;
        yield* group.passLast;
        yield* expectTries(2);
        free.backup = 50.5 * GIB;
        yield* expectTries(2);
        free.backup = 51 * GIB;
        yield* expectTries(3);
        // Another drive may have been the full one, so time allows one more try as well.
        yield* TestClock.adjust("11 minutes");
        yield* expectTries(4);
      }).pipe(Effect.ensuring(restore));
    },
    { backup: true },
  );

  projectFolderTest(
    "a checked merge group stopped for space lands without room for another checkout",
    ({ world, repo, backupWorktreesDir }) => {
      const free = { here: 100 * GIB, backup: 100 * GIB };
      const { restore } = fakeBackupDrive(backupWorktreesDir, free);
      return Effect.gen(function* () {
        const scheduler = yield* VibeScheduler;
        const group = yield* openGroupedReviews(world);
        yield* group.passLast;
        for (let poll = 0; poll < 3; poll += 1) yield* scheduler.drain;
        const { releaseThreadId } = yield* group.leadNow;
        assert.ok(releaseThreadId);
        yield* group.boards.submitReleaseDecision({
          threadId: releaseThreadId,
          verdict: "approve",
          summary: "Checked the combined result.",
        });
        const approved = yield* group.leadNow;
        assert.strictEqual(approved.releaseDecision, "approved");
        yield* group.store.saveItem({
          ...approved,
          status: "needs-you",
          attention: {
            kind: "low-disk",
            message: "Merge paused due to low disk space.",
            at: approved.updatedAt,
            resumeStatus: "merging",
          },
        });
        // The drive the tickets are on still has to have its reserve.
        free.here = 4 * GIB;
        free.backup = GIB;
        yield* group.expectStaysStopped;
        free.here = 5.1 * GIB;
        for (let poll = 0; poll < 4; poll += 1) yield* scheduler.drain;
        assert.strictEqual((yield* group.leadNow).status, "done");
        assert.strictEqual((yield* getItem(group.otherId)).status, "done");
        for (const file of ["schema.txt", "field.txt"])
          assert.strictEqual(runGit(repo, ["cat-file", "-e", `main:${file}`]).exitCode, 0);
      }).pipe(Effect.ensuring(restore));
    },
    { backup: true },
  );

  projectFolderTest(
    "a merge group stopped for space goes to its Builder when the target conflicts meanwhile",
    ({ world, repo, backupWorktreesDir }) => {
      const free = { here: 100 * GIB, backup: 100 * GIB };
      const { restore } = fakeBackupDrive(backupWorktreesDir, free);
      return Effect.gen(function* () {
        const scheduler = yield* VibeScheduler;
        const group = yield* openGroupedReviews(world);
        free.here = 5.1 * GIB;
        free.backup = GIB;
        yield* group.passLast;
        yield* scheduler.drain;
        yield* group.expectStaysStopped;

        // The merge finds this before it needs any room for a checkout.
        NodeFS.writeFileSync(NodePath.join(repo, "schema.txt"), "Other\n");
        for (const args of [
          ["add", "schema.txt"],
          ["commit", "-m", "Add another schema"],
        ])
          assert.strictEqual(runGit(repo, args).exitCode, 0);
        for (let poll = 0; poll < 3; poll += 1) yield* scheduler.drain;
        const lead = yield* group.leadNow;
        assert.strictEqual(lead.status, "working");
        assert.isNull(lead.attention);
      }).pipe(Effect.ensuring(restore));
    },
    { backup: true },
  );

  projectFolderTest(
    "a merge group stopped for space keeps waiting while Git cannot size it, and asks again later",
    ({ world, repo, backupWorktreesDir }) => {
      const free = { here: 100 * GIB, backup: 100 * GIB };
      const { restore } = fakeBackupDrive(backupWorktreesDir, free);
      return Effect.gen(function* () {
        const scheduler = yield* VibeScheduler;
        const group = yield* openGroupedReviews(world);
        free.here = 4 * GIB;
        free.backup = GIB;
        yield* group.passLast;
        yield* scheduler.drain;
        yield* group.expectStaysStopped;
        const { run } = group.boards.git;
        let asked = 0;
        const broken = vi
          .spyOn(group.boards.git, "run")
          .mockImplementation((cwd, args, options) => {
            if (args[0] !== "merge-tree") return run(cwd, args, options);
            asked += 1;
            return Effect.succeed({ exitCode: 128, stdout: "", stderr: "fatal: cannot read" });
          });
        // The target moved, so what the group would land has to be worked out again.
        const moved = runGit(repo, ["commit", "--allow-empty", "-m", "Move the target"]);
        assert.strictEqual(moved.exitCode, 0, moved.stderr);
        free.backup = 100 * GIB;
        for (let poll = 0; poll < 4; poll += 1) yield* scheduler.drain;
        assert.strictEqual(asked, 1);
        assert.strictEqual((yield* group.leadNow).attention?.kind, "low-disk");

        broken.mockRestore();
        yield* TestClock.adjust("61 seconds");
        yield* scheduler.drain;
        assert.strictEqual((yield* group.leadNow).status, "merging");
      }).pipe(Effect.ensuring(restore));
    },
    { backup: true },
  );

  projectFolderTest(
    "tickets that merge alone or are being built still wait for room on their own drive",
    ({ world, backupWorktreesDir }) => {
      const free = { here: 100 * GIB, backup: 100 * GIB };
      const { restore } = fakeBackupDrive(backupWorktreesDir, free);
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({ projectId, maxConcurrentAgents: 2 });
        const building = yield* startItem(world, "Being built");
        const merging = yield* startItem(world, "Merges alone");
        for (const [{ itemId }, resumeStatus] of [
          [building, undefined],
          [merging, "merging"],
        ] as const) {
          const item = yield* getItem(itemId);
          yield* store.saveItem({
            ...item,
            status: "needs-you",
            attention: {
              kind: "low-disk",
              message: "Paused due to low disk space.",
              at: item.updatedAt,
              ...(resumeStatus ? { resumeStatus } : {}),
            },
          });
        }
        const resumed = (itemId: VibeItemId) =>
          Effect.map(
            store.listItemNotes(itemId, 50),
            (notes) =>
              notes.filter(({ text }) => text.startsWith("Disk headroom recovered.")).length,
          );
        free.here = 4 * GIB;
        free.backup = 100 * GIB;
        for (let poll = 0; poll < 3; poll += 1) yield* scheduler.drain;
        for (const { itemId } of [building, merging]) {
          assert.strictEqual((yield* getItem(itemId)).attention?.kind, "low-disk");
          assert.strictEqual(yield* resumed(itemId), 0);
        }
        free.here = 100 * GIB;
        yield* scheduler.drain;
        for (const { itemId } of [building, merging]) {
          assert.notStrictEqual((yield* getItem(itemId)).attention?.kind, "low-disk");
          assert.strictEqual(yield* resumed(itemId), 1);
        }
      }).pipe(Effect.ensuring(restore));
    },
    { backup: true },
  );

  projectFolderTest(
    "leaves an unknown worktree size out of the total and keeps the last known one",
    ({ repo, worktreesDir }) => {
      const { restore } = fakeFreeSpace(13 * GIB);
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const { finish, hideEdits, total } = yield* makeFinisher(repo, worktreesDir);
        const first = yield* finish("first", hideEdits);
        yield* finish("second", hideEdits);
        yield* TestClock.adjust("6 minutes");
        yield* boards.checkFinishedWorktrees;
        assert.deepStrictEqual(yield* total, { count: 2, bytes: 0, unmeasured: 2 });

        // An unreadable folder has no size.
        const locked = NodePath.join(first.worktreePath, "locked");
        NodeFS.mkdirSync(locked);
        NodeFS.chmodSync(locked, 0);
        const unlock = Effect.sync(() => NodeFS.chmodSync(locked, 0o700));
        yield* boards.refreshWorktreeSizes.pipe(Effect.ensuring(unlock));
        const partial = yield* total;
        assert.strictEqual(partial?.unmeasured, 1);
        assert.isAbove(partial?.bytes ?? 0, 0);

        yield* TestClock.adjust("16 minutes");
        yield* boards.refreshWorktreeSizes;
        const known = yield* total;
        assert.strictEqual(known?.unmeasured, 0);
        assert.isAbove(known?.bytes ?? 0, partial?.bytes ?? 0);

        // Failing to measure it again doesn't make the total jump.
        NodeFS.chmodSync(locked, 0);
        yield* TestClock.adjust("7 hours");
        yield* boards.refreshWorktreeSizes.pipe(Effect.ensuring(unlock));
        assert.deepStrictEqual(yield* total, known);
      }).pipe(Effect.ensuring(restore));
    },
  );

  projectFolderTest(
    "tells a ticket that waits for disk space how much finished ones use, and only then",
    ({ repo, worktreesDir }) => {
      const { restore } = fakeFreeSpace(60 * GIB);
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const { finish, hideEdits, total } = yield* makeFinisher(repo, worktreesDir);
        yield* finish("flagged", hideEdits);
        yield* TestClock.adjust("6 minutes");
        yield* boards.checkFinishedWorktrees;
        assert.isUndefined(yield* total);

        // 60 GB is plenty, except for a board that keeps more than that free.
        yield* boards.updateBoard({ projectId, worktreeReserveBytes: 100 * GIB });
        const next = yield* boards.createItem({ projectId, title: "Next", description: "" });
        yield* scheduler.drain;
        yield* boards.checkFinishedWorktrees;
        const finished = yield* total;
        assert.strictEqual(finished?.count, 1);
        const wait = yield* spaceWaitOf(next.itemId);
        assert.isAbove(wait?.neededBytes ?? 0, 100 * GIB);
        assert.deepStrictEqual(wait?.finishedWorktrees, finished);

        yield* boards.updateBoard({ projectId, worktreeReserveBytes: null });
        yield* scheduler.drain;
        yield* boards.checkFinishedWorktrees;
        assert.isUndefined(yield* spaceWaitOf(next.itemId));
        assert.isUndefined(yield* total);
      }).pipe(Effect.ensuring(restore));
    },
  );

  projectFolderTest(
    "updates the board only when its finished worktrees change",
    ({ repo, worktreesDir }) => {
      const { drive, restore } = fakeFreeSpace(13 * GIB);
      return Effect.scoped(
        Effect.gen(function* () {
          const boards = yield* setUp;
          const { finish, hideEdits } = yield* makeFinisher(repo, worktreesDir);
          yield* finish("flagged", hideEdits);
          yield* TestClock.adjust("6 minutes");
          const pushes: number[] = [];
          const subscribed = yield* Deferred.make<void>();
          yield* boards.boardStream(projectId).pipe(
            Stream.runForEach(({ snapshot }) =>
              Effect.sync(() => pushes.push(snapshot.finishedWorktrees?.count ?? 0)).pipe(
                Effect.andThen(Deferred.succeed(subscribed, undefined)),
              ),
            ),
            Effect.forkScoped,
          );
          yield* Deferred.await(subscribed);
          // Pushes are gathered for a moment before they go out.
          const flush = Effect.gen(function* () {
            yield* Effect.promise(() => NodeTimersPromises.setTimeout(10));
            yield* TestClock.adjust("250 millis");
            yield* Effect.promise(() => NodeTimersPromises.setTimeout(10));
          });
          const settle = (count: number) =>
            Effect.gen(function* () {
              for (let attempt = 0; attempt < 100 && pushes.at(-1) !== count; attempt++) {
                yield* flush;
              }
              assert.strictEqual(pushes.at(-1), count);
              return pushes.length;
            });
          yield* boards.checkFinishedWorktrees;
          const shown = yield* settle(1);
          for (let pass = 0; pass < 3; pass++) {
            yield* boards.checkFinishedWorktrees;
            yield* flush;
          }
          drive.free = 100 * GIB;
          yield* boards.checkFinishedWorktrees;
          // Only the last of these passes had something to say.
          assert.strictEqual(yield* settle(0), shown + 1);
        }),
      ).pipe(Effect.ensuring(restore));
    },
  );

  projectFolderTest(
    "returns an item to the queue when the drive fills up during its checkout",
    () =>
      Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const create = vi.spyOn(boards.git, "createWorktree").mockImplementation(() =>
          Effect.fail(
            new VibeGitError({
              operation: "worktree add",
              detail: "fatal: write error: No space left on device",
            }),
          ),
        );
        yield* boards.updateBoard({ projectId, autoDequeue: false });
        const item = yield* boards.createItem({ projectId, title: "Full", description: "" });
        yield* boards.startItem(item.itemId);
        yield* scheduler.drain;
        const waiting = yield* getItem(item.itemId);
        assert.strictEqual(waiting.status, "queued");
        assert.isNull(waiting.attention);
        const wait = yield* spaceWaitOf(item.itemId);
        // The estimate was wrong, so the next try asks for more than was free.
        assert.isAbove(wait?.neededBytes ?? 0, wait?.freeBytes ?? Infinity);
        const tries = create.mock.calls.length;
        yield* scheduler.drain;
        assert.strictEqual(create.mock.calls.length, tries);

        // Started by hand, so it goes on by itself although the board is manual.
        create.mockRestore();
        yield* TestClock.adjust("11 minutes");
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(item.itemId)).status, "working");
      }),
  );

  it.effect(
    "cleans up attachments, worktrees, dead fields, compacted done snapshots, clearDone, low-disk guard, release rotation, and storage maintenance",
    () => {
      const world = newWorld();
      const scratch = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-storage-a-plus-")),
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
      NodeFS.writeFileSync(NodePath.join(repo, "app.txt"), "base\n");
      git(repo, "add", "--all");
      git(repo, "commit", "--message", "initial");
      world.workspaceRoot = repo;

      const tinyPng =
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const makeUpload = (name: string): UploadChatImageAttachment => ({
        type: "image",
        name,
        mimeType: "image/png",
        sizeBytes: 68,
        dataUrl: tinyPng,
      });

      const previousPolicy = process.env.T3CODE_VIBE_STORAGE;
      const prevMinDisk = process.env.T3CODE_VIBE_MIN_FREE_DISK_BYTES;
      const prevMaxRelTurns = process.env.T3CODE_VIBE_MAX_RELEASE_THREAD_TURNS;

      const testServerConfig = Layer.succeed(ServerConfig, {
        attachmentsDir,
        worktreesDir,
        stateDir,
        baseDir: stateDir,
      } as never);

      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        const sql = yield* SqlClient.SqlClient;

        // 1. Attachment cap pre-slicing + ref-safe deletion on deleteItem + restart-safe intake lookup.
        const intake = yield* boards.autoIntake({
          projectId,
          prompt: "Attach screenshot",
          attachments: [makeUpload("intake.png")],
        });
        assert.ok(intake.threadId.startsWith("vibe-intake:"));
        const intakeFiles = NodeFS.readdirSync(attachmentsDir);
        assert.strictEqual(intakeFiles.length, 1);
        const intakeAttachmentId = NodePath.parse(intakeFiles[0]!).name;

        const uploads12 = Array.from({ length: VIBE_MAX_ITEM_ATTACHMENTS + 2 }, (_, idx) =>
          makeUpload(`shot-${idx}.png`),
        );
        const itemWithCap = yield* boards.createItem({
          projectId,
          title: "Capped uploads",
          description: "Should only write 10 files",
          attachments: uploads12,
        });
        assert.strictEqual(itemWithCap.attachments?.length, VIBE_MAX_ITEM_ATTACHMENTS);
        // 1 intake + 10 item files (NOT 12 — excess 2 were never written to disk!).
        assert.strictEqual(
          NodeFS.readdirSync(attachmentsDir).length,
          VIBE_MAX_ITEM_ATTACHMENTS + 1,
        );

        // Create two items referencing the same intake image, then delete one -> file must stay!
        const sharedA = yield* boards.createItem({
          projectId,
          title: "Shared A",
          description: "",
          attachmentIds: [intakeAttachmentId],
        });
        const sharedB = yield* boards.createItem({
          projectId,
          title: "Shared B",
          description: "",
          attachmentIds: [intakeAttachmentId],
        });
        assert.strictEqual(sharedA.attachments?.[0]?.id, intakeAttachmentId);
        assert.strictEqual(sharedB.attachments?.[0]?.id, intakeAttachmentId);

        // Deleting itemWithCap removes its 10 unreferenced files cleanly.
        yield* boards.deleteItem(itemWithCap.itemId);
        assert.strictEqual(NodeFS.readdirSync(attachmentsDir).length, 1);

        // Deleting sharedA keeps the shared intake attachment (referenced by sharedB + live intake thread).
        yield* boards.deleteItem(sharedA.itemId);
        assert.strictEqual(NodeFS.readdirSync(attachmentsDir).length, 1);
        yield* boards.deleteItem(sharedB.itemId);

        // 2. Low-disk preflight pauses worktree creation and auto-recovers when disk space returns.
        yield* boards.updateBoard({
          projectId,
          releaseApproval: "auto",
          autoReleaseReview: true,
        });
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        process.env.T3CODE_VIBE_STORAGE = JSON.stringify({
          [projectId]: { reserveBytes: Number.MAX_SAFE_INTEGER },
        });
        const budgetItem = yield* boards.createItem({
          projectId,
          title: "Owner budget",
          description: "Wait for space",
        });
        yield* scheduler.drain;
        const blocked = yield* getItem(budgetItem.itemId);
        assert.strictEqual(blocked.status, "queued");
        assert.isNull(blocked.attention);
        const budgetWait = yield* spaceWaitOf(budgetItem.itemId);
        assert.include(budgetWait?.message ?? "", "including the checkout");
        assert.isAbove(budgetWait?.freeBytes ?? 0, 0);
        assert.strictEqual(blocked.worktreePath, null);
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(budgetItem.itemId)).updatedAt, blocked.updatedAt);
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        process.env.T3CODE_VIBE_STORAGE = JSON.stringify({ [projectId]: { reserveBytes: 1 } });
        yield* scheduler.drain;
        const admitted = yield* getItem(budgetItem.itemId);
        assert.ok(admitted.worktreePath);
        assert.strictEqual(admitted.status, "working");
        delete process.env.T3CODE_VIBE_STORAGE;
        yield* boards.moveItem({ itemId: budgetItem.itemId, beforeItemId: null });
        yield* boards.deleteItem(budgetItem.itemId);
        yield* boards.updateBoard({ projectId, status: "running", autoDequeue: true });
        process.env.T3CODE_VIBE_MIN_FREE_DISK_BYTES = String(Number.MAX_SAFE_INTEGER);
        const diskItem = yield* boards.createItem({
          projectId,
          title: "Needs disk headroom",
          description: "Wait for free space",
        });
        yield* scheduler.drain;
        const pausedLowDisk = yield* getItem(diskItem.itemId);
        assert.strictEqual(pausedLowDisk.status, "queued");
        assert.isNull(pausedLowDisk.attention);
        assert.strictEqual(pausedLowDisk.worktreePath, null);

        // Restore disk headroom -> starts its worktree from the queue by itself.
        assert.include(
          (yield* spaceWaitOf(diskItem.itemId))?.message ?? "",
          "starts it automatically",
        );
        yield* boards.updateBoard({ projectId, status: "paused" });
        process.env.T3CODE_VIBE_MIN_FREE_DISK_BYTES = "1";
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(diskItem.itemId)).status, "queued");
        // A paused board waits for the owner, not for space.
        assert.isUndefined(yield* spaceWaitOf(diskItem.itemId));
        yield* boards.updateBoard({ projectId, status: "running" });
        yield* scheduler.drain;
        const resumedDisk = yield* getItem(diskItem.itemId);
        assert.strictEqual(resumedDisk.status, "working");
        assert.ok(resumedDisk.worktreePath);

        const usage = yield* boards.cleanupStorage({ projectId, dryRun: true, measureUsage: true });
        const activeUsage = usage.usage?.find(
          (row) => row.worktreePath === resumedDisk.worktreePath,
        );
        assert.strictEqual(activeUsage?.state, "protected");
        assert.isAbove(activeUsage?.bytes ?? 0, 0);

        // A running builder can exhaust the volume long after checkout.
        process.env.T3CODE_VIBE_MIN_FREE_DISK_BYTES = String(Number.MAX_SAFE_INTEGER);
        yield* scheduler.drain;
        const stopped = yield* getItem(diskItem.itemId);
        assert.strictEqual(stopped.attention?.kind, "low-disk");
        assert.strictEqual(stopped.worktreePath, resumedDisk.worktreePath);
        assert.isTrue(
          world.commands.some(
            (cmd) =>
              cmd.type === "thread.turn.interrupt" && cmd.threadId === resumedDisk.workerThreadId,
          ),
        );
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(diskItem.itemId)).status, "needs-you");
        process.env.T3CODE_VIBE_MIN_FREE_DISK_BYTES = "1";
        yield* scheduler.drain;
        const recovered = yield* getItem(diskItem.itemId);
        assert.strictEqual(recovered.status, "working");
        assert.strictEqual(recovered.worktreePath, resumedDisk.worktreePath);

        // When active work is already moving and disk is between the running builder
        // floor (0.6x reserve) and the new-checkout reserve (1.0x reserve), keep
        // additional queued worktree-less items cleanly in `queued` instead of
        // bouncing them into `needs-you (low-disk)`.
        yield* boards.updateBoard({ projectId, maxConcurrentAgents: 2 });
        const throttledItem = yield* boards.createItem({
          projectId,
          title: "Wait in queue while disk is tight",
          description: "Should stay queued while another worktree is active.",
        });
        const fsStats = NodeFS.statfsSync(scratch);
        const freeNow = fsStats.bavail * fsStats.bsize;
        process.env.T3CODE_VIBE_MIN_FREE_DISK_BYTES = String(Math.floor(freeNow * 1.1));
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(diskItem.itemId)).status, "working");
        assert.strictEqual((yield* getItem(throttledItem.itemId)).status, "queued");
        assert.isNull((yield* getItem(throttledItem.itemId)).attention);
        process.env.T3CODE_VIBE_MIN_FREE_DISK_BYTES = "1";
        yield* boards.deleteItem(throttledItem.itemId);
        yield* boards.updateBoard({ projectId, maxConcurrentAgents: 1 });

        // 3. Delete an unmerged item -> removes clean worktree & branch, archives idle worker thread.
        const abandonedWorktree = resumedDisk.worktreePath!;
        const abandonedBranch = resumedDisk.branch!;
        const abandonedThread = resumedDisk.workerThreadId!;
        yield* boards.moveItem({ itemId: diskItem.itemId, beforeItemId: null });
        yield* boards.deleteItem(diskItem.itemId);
        assert.strictEqual(NodeFS.existsSync(abandonedWorktree), false);
        assert.strictEqual(git(repo, "branch", "--list", abandonedBranch), "");
        assert.ok(
          world.commands.some(
            (cmd) => cmd.type === "thread.archive" && cmd.threadId === abandonedThread,
          ),
        );

        // 4. Landed item clears dead fields & worktreePath, compacts snapshot vs full itemDetail,
        //    and rotates canonical Release Agent thread after max turns.
        process.env.T3CODE_VIBE_MAX_RELEASE_THREAD_TURNS = "1";
        yield* boards.updateBoard({
          projectId,
          status: "running",
          releaseApproval: "manual",
          autoReleaseReview: true,
        });
        const item1 = yield* startItem(world, "First landed feature");
        const wt1 = item1.worktreePath!;
        NodeFS.writeFileSync(NodePath.join(wt1, "app.txt"), "base\nfirst\n");
        const rev1 = yield* handInAndOpenReview(world, item1.itemId);
        const detailedGrades: ReadonlyArray<VibeDisciplineGrade> = [
          { discipline: "Programming", grade: "A", findings: "Detailed full finding body." },
        ];
        yield* gradeAndSettle(world, rev1, detailedGrades);
        yield* boards.shipRelease({ projectId });
        yield* scheduler.drain;
        const merging1 = yield* getItem(item1.itemId);
        assert.strictEqual(
          merging1.releaseThreadId,
          ThreadId.make(`${VIBE_RELEASE_THREAD_ID_PREFIX}${projectId}`),
        );
        yield* boards.submitReleaseDecision({
          threadId: merging1.releaseThreadId!,
          verdict: "approve",
          summary: "Clean release 1",
        });
        yield* scheduler.drain;

        const done1 = yield* getItem(item1.itemId);
        assert.strictEqual(done1.status, "done");
        assert.strictEqual(done1.worktreePath, null);
        assert.strictEqual(done1.promptText, null);
        assert.strictEqual(done1.resumeNote, null);
        assert.deepStrictEqual(done1.releaseConflictFiles, []);
        assert.strictEqual(NodeFS.existsSync(wt1), false);
        assert.strictEqual(world.shells.get(done1.workerThreadId!)?.worktreePath, null);

        // Snapshot compacts done findings to "" while itemDetail returns full findings!
        const snap = yield* boards.snapshot(projectId);
        const snapReview = snap.reviews.find((r) => r.reviewId === rev1.reviewId);
        assert.strictEqual(snapReview?.grades[0]?.findings, "");
        const detail = yield* boards.itemDetail(item1.itemId);
        const detailReview = detail.reviews.find((r) => r.reviewId === rev1.reviewId);
        assert.strictEqual(detailReview?.grades[0]?.findings, "Detailed full finding body.");

        // Second release audit rotates away from saturated canonical thread to `:e1`!
        const item2 = yield* startItem(world, "Second landed feature");
        NodeFS.writeFileSync(
          NodePath.join(item2.worktreePath!, "app.txt"),
          "base\nfirst\nsecond\n",
        );
        const rev2 = yield* handInAndOpenReview(world, item2.itemId);
        yield* gradeAndSettle(world, rev2, detailedGrades);
        yield* boards.shipRelease({ projectId });
        yield* scheduler.drain;
        const merging2 = yield* getItem(item2.itemId);
        assert.strictEqual(
          merging2.releaseThreadId,
          ThreadId.make(`${VIBE_RELEASE_THREAD_ID_PREFIX}${projectId}:e1`),
        );
        yield* boards.submitReleaseDecision({
          threadId: merging2.releaseThreadId!,
          verdict: "approve",
          summary: "Clean release 2",
        });
        yield* scheduler.drain;

        // Exercise a post-merge maintenance pass with a real linked checkout.
        const landed = Option.getOrThrow(yield* store.getItem(item2.itemId));
        assert.strictEqual(landed.status, "done");
        const path = item2.worktreePath!;
        const branch = item2.branch!;
        const asset = NodePath.join(path, "app.txt");
        const dropApp = { thresholdBytes: 1, drop: ["app.txt"] };
        // A misconfigured opt-in never stops main's removal of a clean merged checkout.
        for (const [label, sparse] of [
          ["other repository", { ...dropApp, repository: NodePath.join(repo, "..", "elsewhere") }],
          ["worktreeConfig unset", { ...dropApp, repository: repo }],
        ] as const) {
          git(repo, "worktree", "add", "-B", branch, path, "main");
          // @effect-diagnostics-next-line preferSchemaOverJson:off
          process.env.T3CODE_VIBE_STORAGE = JSON.stringify({
            [projectId]: { reserveBytes: 1, sparse },
          });
          const removable = { ...landed, worktreePath: path, branch, keepWorktree: false };
          yield* store.saveItem(removable);
          const removedNotes = yield* boards.retireDoneWorktrees({
            done: removable,
            autoDeployQueued: false,
          });
          assert.isFalse(NodeFS.existsSync(path), `${label}: ${removedNotes.join(" ")}`);
          assert.notInclude(removedNotes.join(" "), "sparse", label);
        }
        // Retention only shrinks a checkout that main keeps, here for a protected local secret file.
        git(repo, "config", "extensions.worktreeConfig", "true");
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        process.env.T3CODE_VIBE_STORAGE = JSON.stringify({
          [projectId]: { reserveBytes: 1, sparse: { ...dropApp, repository: repo } },
        });
        const untracked = NodePath.join(path, ".env");
        const interrupted = { ...landed, worktreePath: path, branch, keepWorktree: false };
        git(repo, "worktree", "add", "-B", branch, path, "main");
        NodeFS.writeFileSync(untracked, "LOCAL_SECRET=keep\n");
        yield* store.saveItem(interrupted);
        const firstRetain = yield* boards.retireDoneWorktrees({
          done: interrupted,
          autoDeployQueued: false,
        });
        assert.include(firstRetain.join(" "), "Retained sparse");
        // An interrupted operation is finished first, then main's removal applies.
        const journal = journalPath(stateDir, landed.itemId, path);
        NodeFS.writeFileSync(
          journal,
          NodeFS.readFileSync(journal, "utf8").replace('"phase":"retained"', '"phase":"applying"'),
        );
        NodeFS.unlinkSync(untracked);
        const recoveredNotes = yield* boards.retireDoneWorktrees({
          done: interrupted,
          autoDeployQueued: false,
        });
        assert.isFalse(NodeFS.existsSync(path), recoveredNotes.join(" "));
        assert.isFalse(NodeFS.existsSync(journal));
        git(repo, "worktree", "add", "-B", branch, path, "main");
        NodeFS.writeFileSync(untracked, "LOCAL_SECRET=keep\n");
        const retained = { ...landed, worktreePath: path, branch, keepWorktree: true };
        yield* store.saveItem(retained);
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        process.env.T3CODE_VIBE_STORAGE = JSON.stringify({
          [projectId]: {
            reserveBytes: 1,
            sparse: { repository: repo, thresholdBytes: 1, drop: ["app.txt"] },
          },
        });
        const keepNotes = yield* boards.retireDoneWorktrees({
          done: retained,
          autoDeployQueued: false,
        });
        assert.include(keepNotes.join(" "), "Keep worktree");
        assert.isTrue(NodeFS.existsSync(asset));
        const eligible = { ...retained, keepWorktree: false };
        yield* store.saveItem({ ...eligible, status: "working" });
        const activeNotes = yield* boards.retireDoneWorktrees({
          done: eligible,
          autoDeployQueued: false,
        });
        assert.include(activeNotes.join(" "), "Active");
        assert.isTrue(NodeFS.existsSync(asset));
        yield* store.saveItem(eligible);
        const notes = yield* boards.retireDoneWorktrees({
          done: eligible,
          autoDeployQueued: false,
        });
        assert.include(notes.join(" "), "Retained sparse");
        assert.isFalse(NodeFS.existsSync(asset));
        assert.strictEqual(NodeFS.readFileSync(untracked, "utf8"), "LOCAL_SECRET=keep\n");
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        process.env.T3CODE_VIBE_STORAGE = JSON.stringify({
          [projectId]: { reserveBytes: Number.MAX_SAFE_INTEGER },
        });
        yield* store.saveItem({
          ...eligible,
          status: "queued",
          workerThreadId: null,
          promptMessageId: null,
          completedAt: null,
        });
        yield* scheduler.drain;
        const pausedRestore = yield* getItem(item2.itemId);
        assert.strictEqual(pausedRestore.attention?.kind, "low-disk");
        assert.isNull(pausedRestore.workerThreadId);
        assert.isFalse(NodeFS.existsSync(asset));
        delete process.env.T3CODE_VIBE_STORAGE;
        const push = world.commands.push.bind(world.commands);
        const filesAtDispatch: string[] = [];
        const dispatch = vi.spyOn(world.commands, "push").mockImplementation((...commands) => {
          for (const command of commands)
            if (command.type === "thread.turn.start") {
              filesAtDispatch.push(NodeFS.readFileSync(asset, "utf8"));
            }
          return push(...commands);
        });
        yield* boards.retryItem(item2.itemId, "end");
        yield* scheduler.drain; // restore and open the builder chat
        yield* scheduler.drain; // dispatch the first turn
        dispatch.mockRestore();
        assert.deepEqual(filesAtDispatch, ["base\nfirst\nsecond\n"]);
        assert.strictEqual(NodeFS.readFileSync(asset, "utf8"), "base\nfirst\nsecond\n");
        yield* Effect.logInfo("C5 sparse checkout Retry", {
          blocked: pausedRestore.attention?.kind,
          workerBeforeRetry: pausedRestore.workerThreadId,
          restoredBeforeTurnStart: filesAtDispatch.length === 1,
        });
        assert.strictEqual((yield* getItem(item2.itemId)).status, "working");
        yield* boards.moveItem({ itemId: item2.itemId, beforeItemId: null });
        yield* store.saveItem(eligible);

        // 5. clearDone clears finished items cleanly.
        const cleared = yield* boards.clearDone({ projectId });
        assert.strictEqual(cleared.deletedCount, 2);
        const afterClear = yield* boards.snapshot(projectId);
        assert.strictEqual(afterClear.items.length, 0);

        // 6. Release retention keeps newest N + latest ever_deployed.
        const deployedOld = makeInitialReleaseRecord({
          releaseId: VibeReleaseId.make("rel-deployed-old"),
          projectId,
          baseBranch: "main",
          workspaceRoot: repo,
          releaseVersion: "v1.0.0",
          status: "shipped",
          autoApproved: true,
          itemIds: [],
          itemTitles: [],
          landedCommits: [],
          createdAt: "2025-01-01T00:00:00.000Z",
          shippedAt: "2025-01-01T00:00:00.000Z",
        });
        yield* store.insertRelease({ ...deployedOld, deployStatus: "succeeded" });
        for (let i = 0; i < 4; i += 1) {
          yield* store.insertRelease(
            makeInitialReleaseRecord({
              releaseId: VibeReleaseId.make(`rel-prune-${i}`),
              projectId,
              baseBranch: "main",
              workspaceRoot: repo,
              releaseVersion: `v1.0.${i + 1}`,
              status: "shipped",
              autoApproved: true,
              itemIds: [],
              itemTitles: [],
              landedCommits: [],
              createdAt: `2025-02-0${i + 1}T00:00:00.000Z`,
              shippedAt: `2025-02-0${i + 1}T00:00:00.000Z`,
            }),
          );
        }
        const prunedReleases = yield* store.pruneOldReleases(projectId, 2);
        assert.isAbove(prunedReleases, 0);
        // Latest ever_deployed release is strictly preserved!
        assert.isTrue(Option.isSome(yield* store.getRelease(deployedOld.releaseId)));

        // 7. runStorageMaintenance auto-archives settled helper threads older than 24h.
        const oldSettled = "2020-01-01T00:00:00.000Z";
        const oldHelperId = ThreadId.make(`vibe-tag:${projectId}:oldhelper`);
        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, created_at, updated_at, settled_override, settled_at
          ) VALUES (
            ${oldHelperId}, ${projectId}, 'Old auto-tag', ${oldSettled}, ${oldSettled}, 'settled', ${oldSettled}
          )
        `;
        yield* scheduler.runStorageMaintenance;
        assert.ok(
          world.commands.some(
            (cmd) => cmd.type === "thread.archive" && cmd.threadId === oldHelperId,
          ),
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (previousPolicy === undefined) delete process.env.T3CODE_VIBE_STORAGE;
            else process.env.T3CODE_VIBE_STORAGE = previousPolicy;
            if (prevMinDisk === undefined) delete process.env.T3CODE_VIBE_MIN_FREE_DISK_BYTES;
            else process.env.T3CODE_VIBE_MIN_FREE_DISK_BYTES = prevMinDisk;
            if (prevMaxRelTurns === undefined)
              delete process.env.T3CODE_VIBE_MAX_RELEASE_THREAD_TURNS;
            else process.env.T3CODE_VIBE_MAX_RELEASE_THREAD_TURNS = prevMaxRelTurns;
            NodeFS.rmSync(scratch, { recursive: true, force: true });
          }),
        ),
        Effect.provide(
          makeLayer(world, { realGit: true, worktreesDir }).pipe(
            Layer.provideMerge(testServerConfig),
          ),
        ),
      );
    },
  );

  it.effect(
    "cleanupStorage sweeps orphaned verification sandboxes and prunes stale locked review registrations",
    () => {
      const world = newWorld();
      const scratch = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-storage-vr-sweep-")),
      );
      const repo = NodePath.join(scratch, "repo");
      const stateDir = NodePath.join(scratch, "state");
      const worktreesDir = NodePath.join(stateDir, "worktrees");
      const attachmentsDir = NodePath.join(stateDir, "attachments");
      NodeFS.mkdirSync(repo, { recursive: true });
      NodeFS.mkdirSync(worktreesDir, { recursive: true });
      NodeFS.mkdirSync(attachmentsDir, { recursive: true });
      const git = (cwd: string, ...args: Array<string>) => {
        const result = runGit(cwd, args);
        if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
        return result.stdout.trim();
      };
      git(repo, "init", "--initial-branch=main");
      git(repo, "config", "user.name", "Test Author");
      git(repo, "config", "user.email", "work@example.com");
      git(repo, "config", "commit.gpgsign", "false");
      NodeFS.writeFileSync(NodePath.join(repo, "app.txt"), "base\n");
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

        // An abandoned verification sandbox folder from an interrupted run.
        const runsDir = resolveVerificationRunsDirectory(stateDir, stateDir);
        const staleRun = NodePath.join(runsDir, "a1b2c3-0");
        NodeFS.mkdirSync(NodePath.join(staleRun, "w"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(staleRun, "w", "left.txt"), "leftover\n");

        // An interrupted review checkout: registration locked `initializing`
        // by Git itself during the add, its folder already gone.
        const bucket = NodePath.join(worktreesDir, NodePath.basename(repo));
        NodeFS.mkdirSync(bucket, { recursive: true });
        const reviewPath = NodePath.join(bucket, "vibe-review-stale123");
        git(repo, "worktree", "add", "--detach", "--force", reviewPath, "main");
        git(repo, "worktree", "lock", "--reason", "initializing", reviewPath);
        NodeFS.rmSync(reviewPath, { recursive: true, force: true });
        assert.include(git(repo, "worktree", "list"), "vibe-review-stale123");

        const result = yield* boards.cleanupStorage({ projectId });
        assert.isFalse(NodeFS.existsSync(staleRun));
        assert.notInclude(git(repo, "worktree", "list"), "vibe-review-stale123");
        assert.isTrue(
          result.notes.some((note) => note.includes("verification sandbox")),
          `notes: ${result.notes.join(" | ")}`,
        );
        assert.isTrue(
          result.notes.some((note) => note.includes("stale locked Git worktree registration")),
          `notes: ${result.notes.join(" | ")}`,
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            NodeFS.rmSync(scratch, { recursive: true, force: true });
          }),
        ),
        Effect.provide(
          makeLayer(world, { realGit: true, worktreesDir }).pipe(
            Layer.provideMerge(testServerConfig),
          ),
        ),
      );
    },
  );

  it.effect(
    "runManagedScratchAndCacheHygiene preserves active Deploy, Release, and live Vibe thread scratch dirs while sweeping finished orphans",
    () => {
      // Provider sessions that are open but idle between turns.
      const openIdleSessions = new Set<ThreadId>();
      const world: World = { ...newWorld(), idleWarmProviderThreads: openIdleSessions };
      const scratch = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-storage-scratch-hygiene-")),
      );
      const repo = NodePath.join(scratch, "repo");
      const stateDir = NodePath.join(scratch, "state");
      const worktreesDir = NodePath.join(stateDir, "worktrees");
      const attachmentsDir = NodePath.join(stateDir, "attachments");
      const scratchRootDir = NodePath.join(scratch, "managed-scratch");
      NodeFS.mkdirSync(repo, { recursive: true });
      NodeFS.mkdirSync(worktreesDir, { recursive: true });
      NodeFS.mkdirSync(attachmentsDir, { recursive: true });
      NodeFS.mkdirSync(scratchRootDir, { recursive: true });
      makeRepository(repo);
      world.workspaceRoot = repo;

      const testServerConfig = Layer.succeed(ServerConfig, {
        attachmentsDir,
        worktreesDir,
        stateDir,
        baseDir: stateDir,
        scratchRootDir,
      } as never);

      return Effect.gen(function* () {
        const nowMs = Date.parse("2026-12-28T16:00:00.000Z");
        const oldIso = "2026-12-28T14:00:00.000Z";
        const recentIso = "2026-12-28T15:58:00.000Z";
        const oldSeconds = Date.parse(oldIso) / 1_000;
        const recentSeconds = Date.parse(recentIso) / 1_000;

        const boards = yield* setUp;
        yield* TestClock.setTime(nowMs);
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        const sql = yield* SqlClient.SqlClient;
        const provider = yield* ProviderService;

        const activeDeployThreadId = ThreadId.make(`vibe-deploy:${projectId}`);
        const finishedDeployThreadId = ThreadId.make(`vibe-deploy:${projectId}:e1`);
        const activeReleaseThreadId = ThreadId.make(`${VIBE_RELEASE_THREAD_ID_PREFIX}${projectId}`);
        const finishedReleaseThreadId = ThreadId.make(
          `${VIBE_RELEASE_THREAD_ID_PREFIX}${projectId}:e1`,
        );
        const runningSessionThreadId = ThreadId.make("vibe-release:standalone-running");
        const runningTurnThreadId = ThreadId.make("vibe-deploy:standalone-turn");
        const bgTaskThreadId = ThreadId.make("vibe-release:standalone-bgtask");
        const detachedWorkerThreadId = ThreadId.make("vibe-deploy:detached-sim");
        const liveProviderThreadId = ThreadId.make("vibe-deploy:provider-starting");
        const activeReviewerThreadId = ThreadId.make("vibe-review:item-active:r1");
        const finishedReviewerThreadId = ThreadId.make("vibe-review:item-active:r0");
        const idleSessionThreadId = ThreadId.make("vibe-release:idle-session");

        // One session is working and one is idle but open. Neither has a row in SQLite.
        world.liveBuilder = liveProviderThreadId;
        openIdleSessions.add(idleSessionThreadId);

        const deployRecord = (
          releaseId: string,
          deployStatus: "running" | "succeeded",
          deployThreadId: ThreadId,
        ): VibeReleaseRecord => ({
          ...makeInitialReleaseRecord({
            releaseId: VibeReleaseId.make(releaseId),
            projectId,
            workspaceRoot: repo,
            baseBranch: "main",
            releaseVersion: null,
            status: "shipped",
            autoApproved: true,
            itemIds: [],
            itemTitles: [],
            landedCommits: [],
            createdAt: oldIso as never,
            shippedAt: oldIso as never,
          }),
          deployStatus,
          deployThreadId,
        });
        const runningRelease = deployRecord("rel-running", "running", activeDeployThreadId);
        const finishedRelease = deployRecord("rel-done", "succeeded", finishedDeployThreadId);
        yield* store.insertRelease(runningRelease);
        yield* store.insertRelease(finishedRelease);

        // Active non-done item owning activeReleaseThreadId + activeReviewerThreadId,
        // plus a completed prior-round review (finishedReviewerThreadId) and a done item.
        const activeItem = yield* boards.createItem({
          projectId,
          title: "Active release check",
          description: "Protect active release and review scratch",
        });
        const activeReviewId = VibeReviewId.make("rev-active-scratch");
        yield* store.saveItem({
          ...Option.getOrThrow(yield* store.getItem(activeItem.itemId)),
          status: "merging",
          releaseThreadId: activeReleaseThreadId,
          activeReviewId,
        });
        yield* store.insertReview({
          reviewId: activeReviewId,
          itemId: activeItem.itemId,
          round: 2,
          reviewerThreadId: activeReviewerThreadId,
          status: "paused",
          targetGrade: "A",
          grades: [],
          summary: null,
          workspaceFingerprint: null,
          reviewedCommit: null,
          promptMessageId: MessageId.make("msg-rev-2"),
          promptDispatchedAt: null,
          promptAttempts: 0,
          nudgedAt: null,
          createdAt: oldIso as never,
          completedAt: null,
        });
        yield* store.insertReview({
          reviewId: VibeReviewId.make("rev-prior-scratch"),
          itemId: activeItem.itemId,
          round: 1,
          reviewerThreadId: finishedReviewerThreadId,
          status: "failed",
          targetGrade: "A",
          grades: [],
          summary: "Prior round done",
          workspaceFingerprint: null,
          reviewedCommit: null,
          promptMessageId: MessageId.make("msg-rev-1"),
          promptDispatchedAt: null,
          promptAttempts: 0,
          nudgedAt: null,
          createdAt: oldIso as never,
          completedAt: oldIso as never,
        });

        const doneItem = yield* boards.createItem({
          projectId,
          title: "Done item",
          description: "Finished release scratch should be swept",
        });
        yield* store.saveItem({
          ...Option.getOrThrow(yield* store.getItem(doneItem.itemId)),
          status: "done",
          releaseThreadId: finishedReleaseThreadId,
          completedAt: oldIso as never,
        });

        // Standalone threads backed by running session, running turn, fresh background task,
        // and unsettled detached process session.
        for (const threadId of [runningSessionThreadId, runningTurnThreadId, bgTaskThreadId]) {
          yield* sql`
            INSERT INTO projection_threads
              (thread_id, project_id, title, created_at, updated_at, runtime_mode, interaction_mode)
            VALUES (${threadId}, ${projectId}, ${threadId}, ${oldIso}, ${oldIso}, 'full-access', 'default')
          `;
        }
        yield* sql`
          INSERT INTO projection_thread_sessions
            (thread_id, status, active_turn_id, updated_at)
          VALUES (${runningSessionThreadId}, 'running', 'turn-live-1', ${recentIso})
        `;
        yield* sql`
          INSERT INTO projection_turns
            (thread_id, turn_id, state, requested_at, checkpoint_files_json)
          VALUES (${runningTurnThreadId}, 'turn-live-2', 'running', ${recentIso}, '[]')
        `;
        yield* sql`
          UPDATE projection_threads
          SET background_task_count = 1, background_tasks_activity_at = ${recentIso}
          WHERE thread_id = ${bgTaskThreadId}
        `;
        yield* sql`
          INSERT INTO vibe_process_sessions
            (token, epoch, thread_id, release_id, worktree, started, settled)
          VALUES ('tok-sim-1', 'epoch-1', ${detachedWorkerThreadId}, ${finishedRelease.releaseId}, ${repo}, ${nowMs}, 0)
        `;

        const provisionOldScratch = (kind: "deploy" | "release", threadId: string) =>
          Effect.tryPromise(async () => {
            const dir = deriveJobScratchDir(scratchRootDir, kind, threadId);
            await provisionManagedScratchDir({
              scratchRoot: scratchRootDir,
              scratchDir: dir,
              owner: {
                kind,
                worktreePath: null,
                jobId: threadId,
                threadId,
                createdAt: oldIso,
              },
            });
            NodeFS.writeFileSync(NodePath.join(dir, "sim-output.txt"), "progress\n");
            NodeFS.utimesSync(NodePath.join(dir, "sim-output.txt"), oldSeconds, oldSeconds);
            NodeFS.utimesSync(
              NodePath.join(dir, ".solla-scratch-owner.json"),
              oldSeconds,
              oldSeconds,
            );
            NodeFS.utimesSync(dir, oldSeconds, oldSeconds);
            return dir;
          }).pipe(Effect.orDie);

        const activeDeployDir = yield* provisionOldScratch("deploy", activeDeployThreadId);
        const finishedDeployDir = yield* provisionOldScratch("deploy", finishedDeployThreadId);
        const activeReleaseDir = yield* provisionOldScratch("release", activeReleaseThreadId);
        const finishedReleaseDir = yield* provisionOldScratch("release", finishedReleaseThreadId);
        const runningSessionDir = yield* provisionOldScratch("release", runningSessionThreadId);
        const runningTurnDir = yield* provisionOldScratch("deploy", runningTurnThreadId);
        const bgTaskDir = yield* provisionOldScratch("release", bgTaskThreadId);
        const detachedWorkerDir = yield* provisionOldScratch("deploy", detachedWorkerThreadId);
        const liveProviderDir = yield* provisionOldScratch("deploy", liveProviderThreadId);
        const idleSessionDir = yield* provisionOldScratch("release", idleSessionThreadId);
        const activeReviewerDir = yield* provisionOldScratch("release", activeReviewerThreadId);
        const finishedReviewerDir = yield* provisionOldScratch("release", finishedReviewerThreadId);

        // Run both manual storage cleanup and periodic storage maintenance.
        yield* boards.cleanupStorage({ projectId });
        const finishedLaterDir = yield* provisionOldScratch("deploy", "vibe-deploy:finished-later");
        yield* scheduler.runStorageMaintenance;

        // Every one of these survives although it is older than the grace window.
        for (const dir of [
          activeDeployDir,
          activeReleaseDir,
          runningSessionDir,
          runningTurnDir,
          bgTaskDir,
          detachedWorkerDir,
          liveProviderDir,
          idleSessionDir,
          activeReviewerDir,
        ]) {
          assert.isTrue(NodeFS.existsSync(dir), `expected active scratch dir to survive: ${dir}`);
        }

        // Finished chats, including an earlier review round of an unfinished item, are swept.
        for (const dir of [
          finishedDeployDir,
          finishedReleaseDir,
          finishedReviewerDir,
          finishedLaterDir,
        ]) {
          assert.isFalse(NodeFS.existsSync(dir), `expected orphan scratch dir to be swept: ${dir}`);
        }

        // A chat that becomes active after the sweep listed the active ones keeps its folder.
        const resumedThreadId = "vibe-deploy:resumed-mid-sweep";
        const resumedDir = yield* provisionOldScratch("deploy", resumedThreadId);
        const listActive = store.listActiveScratchThreadIds;
        let listings = 0;
        const resumeSpy = vi.spyOn(store, "listActiveScratchThreadIds").mockImplementation((now) =>
          listActive(now).pipe(
            Effect.map((ids) => {
              listings += 1;
              return listings === 1 ? ids : new Set([...ids, resumedThreadId]);
            }),
          ),
        );
        yield* boards
          .cleanupStorage({ projectId })
          .pipe(Effect.ensuring(Effect.sync(() => resumeSpy.mockRestore())));
        assert.isTrue(NodeFS.existsSync(resumedDir));
        assert.isAbove(listings, 1);

        // Nothing is swept while the store cannot say which chats are active.
        const freshOrphanDir = yield* provisionOldScratch("deploy", "vibe-deploy:store-err-test");
        const storeSpy = vi
          .spyOn(store, "listActiveScratchThreadIds")
          .mockReturnValue(
            Effect.fail(new PersistenceSqlError({ operation: "simulated store failure" })),
          );
        yield* boards
          .cleanupStorage({ projectId })
          .pipe(Effect.ensuring(Effect.sync(() => storeSpy.mockRestore())));
        assert.isTrue(NodeFS.existsSync(activeDeployDir));
        assert.isTrue(NodeFS.existsSync(freshOrphanDir));

        // Fail safe when provider session lookup fails: recent scratch dirs stay protected by
        // the recency grace window, while truly stale inactive dirs are still swept.
        const recentUnlistedDir = yield* Effect.tryPromise(async () => {
          const threadId = "vibe-deploy:recent-provider-outage";
          const dir = deriveJobScratchDir(scratchRootDir, "deploy", threadId);
          await provisionManagedScratchDir({
            scratchRoot: scratchRootDir,
            scratchDir: dir,
            owner: {
              kind: "deploy",
              worktreePath: null,
              jobId: threadId,
              threadId,
              createdAt: recentIso,
            },
          });
          NodeFS.utimesSync(
            NodePath.join(dir, ".solla-scratch-owner.json"),
            recentSeconds,
            recentSeconds,
          );
          NodeFS.utimesSync(dir, recentSeconds, recentSeconds);
          return dir;
        }).pipe(Effect.orDie);
        const providerSpy = vi
          .spyOn(provider, "listSessions")
          .mockReturnValue(Effect.die("provider unavailable") as never);
        yield* boards
          .cleanupStorage({ projectId })
          .pipe(Effect.ensuring(Effect.sync(() => providerSpy.mockRestore())));
        assert.isTrue(NodeFS.existsSync(recentUnlistedDir));
        assert.isFalse(NodeFS.existsSync(freshOrphanDir));

        // Once the active Deploy finishes and the active Release item finishes, their scratch
        // directories are swept cleanly on the next hygiene pass.
        yield* store.saveRelease({
          ...runningRelease,
          deployStatus: "succeeded",
          deployCompletedAt: recentIso as never,
        });
        yield* store.saveItem({
          ...Option.getOrThrow(yield* store.getItem(activeItem.itemId)),
          status: "done",
          completedAt: recentIso as never,
        });
        yield* sql`UPDATE vibe_reviews SET status = 'passed', completed_at = ${recentIso} WHERE review_id = ${activeReviewId}`;
        yield* sql`UPDATE vibe_process_sessions SET settled = 1 WHERE token = 'tok-sim-1'`;
        delete world.liveBuilder;
        openIdleSessions.clear();

        yield* boards.cleanupStorage({ projectId });
        assert.isFalse(NodeFS.existsSync(idleSessionDir));
        assert.isFalse(NodeFS.existsSync(resumedDir));
        assert.isFalse(NodeFS.existsSync(activeDeployDir));
        assert.isFalse(NodeFS.existsSync(activeReleaseDir));
        assert.isFalse(NodeFS.existsSync(activeReviewerDir));
        assert.isFalse(NodeFS.existsSync(detachedWorkerDir));
        assert.isFalse(NodeFS.existsSync(liveProviderDir));
        assert.isFalse(NodeFS.existsSync(recentUnlistedDir));
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            NodeFS.rmSync(scratch, { recursive: true, force: true });
          }),
        ),
        Effect.provide(
          makeLayer(world, { realGit: true, worktreesDir }).pipe(
            Layer.provideMerge(testServerConfig),
          ),
        ),
      );
    },
  );

  it.effect(
    "reclaims shipped checkouts Git no longer lists: clean ones automatically, gone ones by clearing the record, and local work only by confirmed discard",
    () => {
      const world = newWorld();
      const scratch = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-storage-unregistered-")),
      );
      const repo = NodePath.join(scratch, "repo");
      const stateDir = NodePath.join(scratch, "state");
      const worktreesDir = NodePath.join(stateDir, "worktrees");
      const attachmentsDir = NodePath.join(stateDir, "attachments");
      NodeFS.mkdirSync(repo, { recursive: true });
      NodeFS.mkdirSync(attachmentsDir, { recursive: true });
      const git = (cwd: string, ...args: Array<string>) => {
        const result = runGit(cwd, args);
        if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
        return result.stdout.trim();
      };
      git(repo, "init", "--initial-branch=main");
      git(repo, "config", "user.name", "Test Author");
      git(repo, "config", "user.email", "work@example.com");
      git(repo, "config", "commit.gpgsign", "false");
      NodeFS.writeFileSync(NodePath.join(repo, "app.txt"), "base\n");
      NodeFS.writeFileSync(NodePath.join(repo, ".gitignore"), "node_modules/\n");
      git(repo, "add", "--all");
      git(repo, "commit", "--message", "initial");
      world.workspaceRoot = repo;
      const bucket = NodePath.join(worktreesDir, NodePath.basename(repo));
      NodeFS.mkdirSync(bucket, { recursive: true });

      const testServerConfig = Layer.succeed(ServerConfig, {
        attachmentsDir,
        worktreesDir,
        stateDir,
        baseDir: stateDir,
      } as never);

      return Effect.gen(function* () {
        const boards = yield* setUp;
        const store = yield* VibeStore;

        // A Done item whose checkout shipped: one commit fast-forwarded onto main.
        const shipped = (slug: string) =>
          Effect.gen(function* () {
            const branch = `vibe/${slug}`;
            const path = NodePath.join(bucket, `vibe-${slug}`);
            git(repo, "worktree", "add", "-b", branch, path, "main");
            NodeFS.writeFileSync(NodePath.join(path, `${slug}.txt`), `${slug}\n`);
            git(path, "add", "--all");
            git(path, "commit", "--message", slug);
            git(repo, "merge", "--ff-only", branch);
            NodeFS.mkdirSync(NodePath.join(path, "node_modules"), { recursive: true });
            NodeFS.writeFileSync(NodePath.join(path, "node_modules", "cache.js"), "1\n");
            const created = yield* boards.createItem({
              projectId,
              title: `Shipped ${slug}`,
              description: "Done",
            });
            yield* store.saveItem({
              ...Option.getOrThrow(yield* store.getItem(created.itemId)),
              status: "done",
              workspaceKind: "worktree",
              baseBranch: "main",
              repositoryRoot: repo,
              completedAt: "2026-06-01T12:00:00.000Z",
              mergedCommit: git(repo, "rev-parse", "main"),
              worktreePath: path,
              branch,
            });
            return { itemId: created.itemId, branch, path };
          });
        // Git forgets a checkout when its admin entry is pruned with its .git file gone.
        const forget = (path: string) => {
          NodeFS.rmSync(NodePath.join(path, ".git"));
          git(repo, "worktree", "prune");
        };

        const clean = yield* shipped("clean-leftover");
        forget(clean.path);
        const dirty = yield* shipped("local-work");
        forget(dirty.path);
        NodeFS.writeFileSync(NodePath.join(dirty.path, "notes.txt"), "unsaved notes\n");
        const gone = yield* shipped("already-gone");
        NodeFS.rmSync(gone.path, { recursive: true, force: true });

        const inventory = yield* boards.cleanupStorage({ projectId, dryRun: true });
        const rowFor = (path: string) =>
          inventory.keptDetails?.find((row) => row.worktreePath === path);
        assert.strictEqual(rowFor(clean.path)?.removableCleanly, true);
        assert.strictEqual(rowFor(clean.path)?.reason, null);
        const dirtyRow = rowFor(dirty.path);
        assert.strictEqual(dirtyRow?.itemId, dirty.itemId);
        assert.strictEqual(dirtyRow?.reason, "uncommitted-changes");
        assert.strictEqual(dirtyRow?.discardable, true);
        assert.include(dirtyRow?.dirtyFiles ?? [], "notes.txt");
        assert.include(dirtyRow?.detail ?? "", "differs from the merged commit");
        assert.isUndefined(rowFor(gone.path));
        assert.isFalse((inventory.keptDetails ?? []).some((row) => row.reason === "unregistered"));

        // The background sweep reclaims what is provably disposable on its own.
        yield* boards.retireDoneWorktrees();
        assert.isFalse(NodeFS.existsSync(clean.path));
        assert.strictEqual(git(repo, "branch", "--list", clean.branch), "");
        assert.strictEqual((yield* getItem(clean.itemId)).worktreePath, null);
        assert.strictEqual((yield* getItem(gone.itemId)).worktreePath, null);
        assert.strictEqual(git(repo, "branch", "--list", gone.branch), "");
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(dirty.path, "notes.txt"), "utf8"),
          "unsaved notes\n",
        );
        assert.strictEqual((yield* getItem(dirty.itemId)).worktreePath, dirty.path);

        const discarded = yield* boards.cleanupStorage({
          projectId,
          forceRemoveItemIds: [dirty.itemId],
          discardTokens: [dirtyRow!.discardToken!],
        });
        assert.strictEqual(discarded.removedWorktrees, 1, discarded.notes.join(" | "));
        assert.isFalse(NodeFS.existsSync(dirty.path));
        assert.strictEqual(git(repo, "branch", "--list", dirty.branch), "");
        assert.strictEqual((yield* getItem(dirty.itemId)).worktreePath, null);
        assert.deepStrictEqual(discarded.keptDetails, []);

        // The whole repository folder under the managed worktrees root was
        // deleted: the root itself is present, so the checkout is gone too.
        const bucketGone = yield* shipped("bucket-gone");
        NodeFS.rmSync(bucket, { recursive: true, force: true });
        git(repo, "worktree", "prune");
        const afterBucket = yield* boards.cleanupStorage({ projectId, dryRun: true });
        assert.deepStrictEqual(afterBucket.keptDetails, []);
        yield* boards.retireDoneWorktrees();
        assert.strictEqual((yield* getItem(bucketGone.itemId)).worktreePath, null);
        assert.strictEqual(git(repo, "branch", "--list", bucketGone.branch), "");
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            NodeFS.rmSync(scratch, { recursive: true, force: true });
          }),
        ),
        Effect.provide(
          makeLayer(world, { realGit: true, worktreesDir }).pipe(
            Layer.provideMerge(testServerConfig),
          ),
        ),
      );
    },
  );
});

describe("automatic finished Vibe worktree lifecycle cleanup", () => {
  it.effect(
    "automatically cleans up shipped dirty worktrees, superseded deploy-recovery worktrees with unmerged commits, and deleted/cleared dirty worktrees while preserving kept, active, and staged checkouts",
    () => {
      const world = newWorld();
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-auto-clean-"));
      const repo = NodePath.join(scratch, "acme");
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
      NodeFS.mkdirSync(NodePath.join(repo, "windows", "flutter"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(repo, "windows", "flutter", "generated_plugin_registrant.cc"),
        "// original\n",
      );
      NodeFS.writeFileSync(NodePath.join(repo, ".gitignore"), ".dart_tool/\ncustom-out/\n");
      git(repo, "add", "--all");
      git(repo, "commit", "--message", "initial");
      const mainCommit = git(repo, "rev-parse", "main");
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
        const scheduler = yield* VibeScheduler;
        const sql = yield* SqlClient.SqlClient;
        const bucketDir = NodePath.join(worktreesDir, NodePath.basename(repo));
        NodeFS.mkdirSync(bucketDir, { recursive: true });
        const ts = "2026-12-15T10:00:00.000Z";

        // 1. Shipped item (Keep worktree OFF) with tracked build-generated edits,
        // ignored build directories, and .solla-cache logs is clean-removable in dryRun
        // and removed automatically by maintenance (with idempotent re-runs).
        const shippedItem = yield* boards.createItem({
          projectId,
          title: "Shipped with generated build artifacts",
          description: "Auto-clean after ship",
        });
        const shippedWt = NodePath.join(bucketDir, "vibe-shipped-generated");
        git(repo, "worktree", "add", "-b", "vibe/shipped-generated", shippedWt, "main");
        NodeFS.writeFileSync(
          NodePath.join(shippedWt, "windows", "flutter", "generated_plugin_registrant.cc"),
          "// regenerated by build\n",
        );
        NodeFS.mkdirSync(NodePath.join(shippedWt, ".dart_tool"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(shippedWt, ".dart_tool", "package_config.json"),
          '{"configVersion":2}\n',
        );
        NodeFS.mkdirSync(NodePath.join(shippedWt, "custom-out"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(shippedWt, "custom-out", "bundle.bin"), "bytes\n");
        NodeFS.mkdirSync(NodePath.join(shippedWt, ".solla-cache", "verify", "logs"), {
          recursive: true,
        });
        NodeFS.writeFileSync(
          NodePath.join(shippedWt, ".solla-cache", "verify", "logs", "verify-1.txt"),
          "passed\n",
        );
        const storedShipped = Option.getOrThrow(yield* store.getItem(shippedItem.itemId));
        yield* store.saveItem({
          ...storedShipped,
          status: "done",
          workspaceKind: "worktree",
          repositoryRoot: repo,
          branch: "vibe/shipped-generated",
          baseBranch: "main",
          worktreePath: shippedWt,
          mergedCommit: mainCommit,
          completedAt: ts,
        });

        // 2. Superseded deploy-recovery item (mergedCommit === null, deployRecovery !== null)
        // with unmerged commits, .gitignore edits, and .solla-cache logs cleans up automatically
        // once a newer/retry deploy succeeds (settling its idle worker thread automatically).
        const recoveryItem = yield* boards.createItem({
          projectId,
          title: "Resolve failed deploy for v1.0.0",
          description: "Superseded recovery attempt",
        });
        const recoveryWt = NodePath.join(bucketDir, "vibe-superseded-recovery");
        git(repo, "worktree", "add", "-b", "vibe/superseded-recovery", recoveryWt, "main");
        NodeFS.writeFileSync(NodePath.join(recoveryWt, "fix.txt"), "unmerged recovery fix\n");
        git(recoveryWt, "add", "fix.txt");
        git(recoveryWt, "commit", "--message", "recovery wip");
        NodeFS.appendFileSync(NodePath.join(recoveryWt, ".gitignore"), "\n# local edit\n");
        NodeFS.mkdirSync(NodePath.join(recoveryWt, ".solla-cache", "v1-0-0-deploy", "logs"), {
          recursive: true,
        });
        NodeFS.writeFileSync(
          NodePath.join(
            recoveryWt,
            ".solla-cache",
            "v1-0-0-deploy",
            "logs",
            "artifact-digests.txt",
          ),
          "digest\n",
        );
        const recoveryReleaseId = VibeReleaseId.make("release-superseded-auto-clean");
        const recoveryDeployThreadId = ThreadId.make("vibe-deploy:release-superseded-auto-clean");
        const recoveryWorkerThreadId = ThreadId.make(`vibe-item:${recoveryItem.itemId}`);
        yield* store.insertRelease({
          ...makeInitialReleaseRecord({
            releaseId: recoveryReleaseId,
            projectId,
            baseBranch: "main",
            workspaceRoot: repo,
            releaseVersion: "v1.0.0",
            status: "shipped",
            autoApproved: true,
            itemIds: [VibeItemId.make("prior-shipped-item")],
            itemTitles: ["Prior shipped item"],
            landedCommits: [mainCommit],
            createdAt: ts,
            shippedAt: ts,
          }),
          deployStatus: "running",
          deployThreadId: recoveryDeployThreadId,
        });
        const storedRecovery = Option.getOrThrow(yield* store.getItem(recoveryItem.itemId));
        yield* store.saveItem({
          ...storedRecovery,
          status: "needs-you",
          workerThreadId: recoveryWorkerThreadId,
          workspaceKind: "worktree",
          repositoryRoot: repo,
          branch: "vibe/superseded-recovery",
          baseBranch: "main",
          worktreePath: recoveryWt,
          mergedCommit: null,
          deployRecovery: {
            releaseId: recoveryReleaseId,
            targetBranch: "main",
            deployThreadId: recoveryDeployThreadId,
            failedAt: ts,
            manual: false,
          },
        });
        yield* store.saveDeployHold(recoveryReleaseId, recoveryItem.itemId);
        world.shells.set(recoveryWorkerThreadId, {
          id: recoveryWorkerThreadId,
          projectId,
          title: recoveryItem.title,
          worktreePath: recoveryWt,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          isSideChat: false,
          session: null,
          hasPendingApprovals: false,
          hasPendingUserInput: false,
        } as never);
        yield* sql`INSERT INTO projection_threads(thread_id,project_id,title,worktree_path,created_at,updated_at)
          VALUES (${recoveryWorkerThreadId},${projectId},${recoveryItem.title},${recoveryWt},${ts},${ts})`;

        // 3. Protected checkouts: Keep worktree ON, active working item, and staged ready-to-release item.
        const keptItem = yield* boards.createItem({
          projectId,
          title: "Kept shipped worktree",
          description: "Protected by Keep worktree",
          keepWorktree: true,
        });
        const keptWt = NodePath.join(bucketDir, "vibe-kept-shipped");
        git(repo, "worktree", "add", "-b", "vibe/kept-shipped", keptWt, "main");
        NodeFS.writeFileSync(
          NodePath.join(keptWt, "windows", "flutter", "generated_plugin_registrant.cc"),
          "// regenerated\n",
        );
        const storedKept = Option.getOrThrow(yield* store.getItem(keptItem.itemId));
        yield* store.saveItem({
          ...storedKept,
          status: "done",
          workspaceKind: "worktree",
          repositoryRoot: repo,
          branch: "vibe/kept-shipped",
          baseBranch: "main",
          worktreePath: keptWt,
          mergedCommit: mainCommit,
          completedAt: ts,
        });

        const activeItem = yield* boards.createItem({
          projectId,
          title: "Active working item",
          description: "Must stay protected",
          keepWorktree: false,
        });
        const activeWt = NodePath.join(bucketDir, "vibe-active-working");
        git(repo, "worktree", "add", "-b", "vibe/active-working", activeWt, "main");
        const storedActive = Option.getOrThrow(yield* store.getItem(activeItem.itemId));
        yield* store.saveItem({
          ...storedActive,
          status: "working",
          workspaceKind: "worktree",
          repositoryRoot: repo,
          branch: "vibe/active-working",
          baseBranch: "main",
          worktreePath: activeWt,
        });

        const stagedItem = yield* boards.createItem({
          projectId,
          title: "Staged for release item",
          description: "Must stay protected",
          keepWorktree: false,
        });
        const stagedWt = NodePath.join(bucketDir, "vibe-staged-release");
        git(repo, "worktree", "add", "-b", "vibe/staged-release", stagedWt, "main");
        const storedStaged = Option.getOrThrow(yield* store.getItem(stagedItem.itemId));
        yield* store.saveItem({
          ...storedStaged,
          status: "ready-to-release",
          workspaceKind: "worktree",
          repositoryRoot: repo,
          branch: "vibe/staged-release",
          baseBranch: "main",
          worktreePath: stagedWt,
        });

        // dryRun inspection reports the dirty shipped worktree as clean/ready-to-remove (not manual discard),
        // and reports the Keep-worktree item accurately as kept by request.
        const dryBefore = yield* boards.cleanupStorage({
          projectId,
          dryRun: true,
          measureUsage: true,
        });
        const shippedDetail = dryBefore.keptDetails?.find(
          (entry) => entry.itemId === shippedItem.itemId,
        );
        assert.isDefined(shippedDetail);
        assert.isTrue(shippedDetail?.removableCleanly, shippedDetail?.detail);
        assert.isNull(shippedDetail?.reason);
        assert.strictEqual(
          dryBefore.usage?.find((row) => row.worktreePath === shippedWt)?.state,
          "clean",
        );
        const keptDetail = dryBefore.keptDetails?.find((entry) => entry.itemId === keptItem.itemId);
        assert.isDefined(keptDetail);
        assert.isTrue(keptDetail?.keepWorktree);
        assert.isFalse(keptDetail?.removableCleanly);
        assert.include(keptDetail?.detail ?? "", "Turn off Keep worktree");

        // Completing the deploy supersedes the recovery item; settle its worker thread in SQLite
        // when thread.settle is dispatched (simulated via world.commands hook below) and verify
        // both the shipped dirty worktree and the superseded recovery worktree auto-clean.
        yield* boards.submitDeployResult({
          threadId: recoveryDeployThreadId,
          status: "succeeded",
          summary: "Deploy retry succeeded.",
        });
        // Settle the projection row in test SQLite (the real engine projects thread.settle)
        // and run storage maintenance to verify full end-to-end sweep + idempotency.
        yield* sql`UPDATE projection_threads SET settled_override='settled', settled_at=${ts} WHERE thread_id=${recoveryWorkerThreadId}`;
        yield* scheduler.runStorageMaintenance;

        assert.isFalse(NodeFS.existsSync(shippedWt));
        assert.strictEqual(git(repo, "branch", "--list", "vibe/shipped-generated"), "");
        assert.isNull((yield* getItem(shippedItem.itemId)).worktreePath);

        assert.isFalse(NodeFS.existsSync(recoveryWt));
        assert.strictEqual(git(repo, "branch", "--list", "vibe/superseded-recovery"), "");
        assert.strictEqual((yield* getItem(recoveryItem.itemId)).status, "done");
        assert.isNull((yield* getItem(recoveryItem.itemId)).worktreePath);

        // Protected checkouts remain intact.
        assert.isTrue(NodeFS.existsSync(keptWt));
        assert.isTrue(NodeFS.existsSync(activeWt));
        assert.isTrue(NodeFS.existsSync(stagedWt));

        // 4. Deleted/abandoned item with unmerged commits, tracked edits, and .solla-cache logs
        // is automatically removed when deleted with Keep worktree off.
        const abandonedItem = yield* boards.createItem({
          projectId,
          title: "Abandoned card",
          description: "Deleted before shipping",
          keepWorktree: false,
        });
        const abandonedWt = NodePath.join(bucketDir, "vibe-abandoned-dirty");
        git(repo, "worktree", "add", "-b", "vibe/abandoned-dirty", abandonedWt, "main");
        NodeFS.writeFileSync(NodePath.join(abandonedWt, "wip.txt"), "unmerged\n");
        git(abandonedWt, "add", "wip.txt");
        git(abandonedWt, "commit", "--message", "abandoned commit");
        NodeFS.writeFileSync(
          NodePath.join(abandonedWt, "windows", "flutter", "generated_plugin_registrant.cc"),
          "// dirty\n",
        );
        const storedAbandoned = Option.getOrThrow(yield* store.getItem(abandonedItem.itemId));
        yield* store.saveItem({
          ...storedAbandoned,
          status: "needs-you",
          workspaceKind: "worktree",
          repositoryRoot: repo,
          branch: "vibe/abandoned-dirty",
          baseBranch: "main",
          worktreePath: abandonedWt,
        });
        yield* boards.deleteItem(abandonedItem.itemId);
        assert.isFalse(NodeFS.existsSync(abandonedWt));
        assert.strictEqual(git(repo, "branch", "--list", "vibe/abandoned-dirty"), "");
        assert.lengthOf(yield* store.listDeletedWorktrees(projectId), 0);

        // 5. Turning off Keep worktree on the kept shipped worktree cleans it immediately.
        yield* boards.setWorktreeRetention({ projectId, itemId: keptItem.itemId, keep: false });
        assert.isFalse(NodeFS.existsSync(keptWt));
        assert.strictEqual(git(repo, "branch", "--list", "vibe/kept-shipped"), "");

        // 6. Maintenance sweep is idempotent once everything eligible is cleaned.
        yield* scheduler.runStorageMaintenance;
        assert.isTrue(NodeFS.existsSync(activeWt));
        assert.isTrue(NodeFS.existsSync(stagedWt));

        // 7. Real-Git persistent lock on both a shipped Done item and a deleted item
        // (where real `git worktree remove --force` deletes `.git/worktrees/<name>`
        // before exiting non-zero) defers cleanly and recovers on the next maintenance sweep.
        if ((process.getuid?.() ?? 0) !== 0) {
          const lockedShipped = yield* boards.createItem({
            projectId,
            title: "Shipped with transient OS lock",
            description: "Deferred sweep after real git partial failure",
            keepWorktree: false,
          });
          const lockedShippedWt = NodePath.join(bucketDir, "vibe-locked-shipped-sweep");
          git(repo, "worktree", "add", "-b", "vibe/locked-shipped-sweep", lockedShippedWt, "main");
          const shippedLockedDir = NodePath.join(lockedShippedWt, "locked-build");
          NodeFS.mkdirSync(shippedLockedDir, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(shippedLockedDir, "artifact.bin"), "locked\n");
          NodeFS.chmodSync(shippedLockedDir, 0o555);
          yield* store.saveItem({
            ...Option.getOrThrow(yield* store.getItem(lockedShipped.itemId)),
            status: "done",
            workspaceKind: "worktree",
            repositoryRoot: repo,
            branch: "vibe/locked-shipped-sweep",
            baseBranch: "main",
            worktreePath: lockedShippedWt,
            mergedCommit: mainCommit,
            completedAt: ts,
          });

          const lockedDeleted = yield* boards.createItem({
            projectId,
            title: "Deleted with transient OS lock",
            description: "Deleted record survives partial removal until lock clears",
            keepWorktree: false,
          });
          const lockedDeletedWt = NodePath.join(bucketDir, "vibe-locked-deleted-sweep");
          git(repo, "worktree", "add", "-b", "vibe/locked-deleted-sweep", lockedDeletedWt, "main");
          const deletedLockedDir = NodePath.join(lockedDeletedWt, "locked-build");
          NodeFS.mkdirSync(deletedLockedDir, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(deletedLockedDir, "artifact.bin"), "locked\n");
          NodeFS.chmodSync(deletedLockedDir, 0o555);
          yield* store.saveItem({
            ...Option.getOrThrow(yield* store.getItem(lockedDeleted.itemId)),
            status: "needs-you",
            workspaceKind: "worktree",
            repositoryRoot: repo,
            branch: "vibe/locked-deleted-sweep",
            baseBranch: "main",
            worktreePath: lockedDeletedWt,
          });

          yield* Effect.gen(function* () {
            // First attempts fail on the chmod 0o555 subdir after real Git unregisters admin dirs.
            yield* boards.deleteItem(lockedDeleted.itemId);
            yield* scheduler.runStorageMaintenance;
            assert.isTrue(NodeFS.existsSync(lockedShippedWt));
            assert.isTrue(NodeFS.existsSync(lockedDeletedWt));
            assert.strictEqual(
              (yield* getItem(lockedShipped.itemId)).worktreePath,
              lockedShippedWt,
            );
            assert.lengthOf(yield* store.listDeletedWorktrees(projectId), 1);

            // Unlock both subdirs and run the next maintenance sweep: both recover completely.
            NodeFS.chmodSync(shippedLockedDir, 0o755);
            NodeFS.chmodSync(deletedLockedDir, 0o755);
            yield* scheduler.runStorageMaintenance;

            assert.isFalse(NodeFS.existsSync(lockedShippedWt));
            assert.strictEqual(git(repo, "branch", "--list", "vibe/locked-shipped-sweep"), "");
            assert.isNull((yield* getItem(lockedShipped.itemId)).worktreePath);

            assert.isFalse(NodeFS.existsSync(lockedDeletedWt));
            assert.strictEqual(git(repo, "branch", "--list", "vibe/locked-deleted-sweep"), "");
            assert.lengthOf(yield* store.listDeletedWorktrees(projectId), 0);
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (NodeFS.existsSync(shippedLockedDir)) NodeFS.chmodSync(shippedLockedDir, 0o755);
                if (NodeFS.existsSync(deletedLockedDir)) NodeFS.chmodSync(deletedLockedDir, 0o755);
              }),
            ),
          );
        }
      }).pipe(
        Effect.provide(
          makeLayer(world, { realGit: true, worktreesDir }).pipe(
            Layer.provideMerge(testServerConfig),
          ),
        ),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );
});

describe("Vibe worktree setup after a partial attempt", () => {
  const setUpRepository = (prefix: string) => {
    const scratch = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));
    const repo = NodePath.join(scratch, "Acme");
    const stateDir = NodePath.join(scratch, "state");
    const worktreesDir = NodePath.join(stateDir, "worktrees");
    NodeFS.mkdirSync(repo, { recursive: true });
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
    NodeFS.writeFileSync(NodePath.join(repo, "app.txt"), "base\n");
    git(repo, "add", "--all");
    git(repo, "commit", "--message", "initial");
    const serverConfig = Layer.succeed(ServerConfig, {
      attachmentsDir: NodePath.join(stateDir, "attachments"),
      worktreesDir,
      stateDir,
      baseDir: stateDir,
    } as never);
    return { scratch, repo, worktreesDir, git, serverConfig };
  };

  it.effect("clears a leftover checkout at the item's path before creating its worktree", () => {
    const world = newWorld();
    const { scratch, repo, worktreesDir, git, serverConfig } = setUpRepository("vibe-leftover-");
    world.workspaceRoot = repo;
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const scheduler = yield* VibeScheduler;
      const created = yield* boards.createItem({
        projectId,
        title: "Fix the login timeout",
        description: "[inspection] Inspect the login form.",
      });
      const branch = vibeBranchName(created.title, created.itemId);
      const expected = expectedVibeWorktreePath({ root: repo, worktreesDir, branch });
      // What an interrupted first attempt left: files, no `.git`, no registration, no branch.
      NodeFS.mkdirSync(NodePath.join(expected, "Assets"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(expected, "Assets", "partial.mat"), "partial\n");

      yield* scheduler.drain;
      const item = yield* getItem(created.itemId);
      assert.strictEqual(item.attention, null);
      assert.strictEqual(item.workspaceKind, "worktree");
      assert.strictEqual(item.worktreePath, expected);
      assert.isFalse(NodeFS.existsSync(NodePath.join(expected, "Assets", "partial.mat")));
      assert.strictEqual(git(expected, "branch", "--show-current"), branch);
    }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true }))),
      Effect.provide(
        makeLayer(world, { realGit: true, worktreesDir }).pipe(Layer.provideMerge(serverConfig)),
      ),
    );
  });

  it.effect("leads with the plain reason and keeps git's words fenced in the notes", () => {
    const world = newWorld();
    const { scratch, repo, worktreesDir, git, serverConfig } = setUpRepository("vibe-refused-");
    world.workspaceRoot = repo;
    return Effect.gen(function* () {
      const boards = yield* setUp;
      const scheduler = yield* VibeScheduler;
      const created = yield* boards.createItem({
        projectId,
        title: "Fix the login timeout",
        description: "[inspection] Inspect the login form.",
      });
      const branch = vibeBranchName(created.title, created.itemId);
      // A branch that already holds work is never deleted, so git refuses to reuse its name.
      git(repo, "branch", branch, "main");
      git(repo, "checkout", "-q", branch);
      git(repo, "commit", "--allow-empty", "-m", "someone's work");
      git(repo, "checkout", "-q", "main");

      yield* scheduler.drain;
      const item = yield* getItem(created.itemId);
      const reason = `Could not create the item's git worktree: The branch ${branch} already exists, left by an earlier attempt or made by hand. See what's on it with \`git log ${branch}\`. If you don't need it, delete it with \`git branch -D ${branch}\`, then Retry.`;
      assert.strictEqual(item.status, "needs-you");
      assert.deepInclude(item.attention, {
        kind: "setup-failed",
        message: `${reason}\nGit said: fatal: a branch named '${branch}' already exists`,
      });
      const notes = (yield* boards.itemDetail(created.itemId)).notes.filter((note) =>
        note.text.startsWith("Needs you:"),
      );
      assert.deepStrictEqual(
        notes.map((note) => note.text),
        [
          `Needs you: ${reason}\n\nGit said:\n\n\`\`\`text\nfatal: a branch named '${branch}' already exists\n\`\`\``,
        ],
      );
      // The branch with work survives the failed attempt's cleanup.
      assert.notStrictEqual(git(repo, "branch", "--list", branch), "");
    }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true }))),
      Effect.provide(
        makeLayer(world, { realGit: true, worktreesDir }).pipe(Layer.provideMerge(serverConfig)),
      ),
    );
  });
});
