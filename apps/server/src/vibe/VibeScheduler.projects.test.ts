// @effect-diagnostics nodeBuiltinImport:off - The worktree test builds a throwaway git repository in a temp directory.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  NonNegativeInt,
  VibeHostResourceName,
  ProjectId,
  MessageId,
  VibeReleaseId,
  ThreadId,
  VIBE_MAX_CONCURRENT_AGENTS_GLOBAL,
  VIBE_WORKER_THREAD_ID_PREFIX,
  VibeItemId,
  VibeResourceLeaseId,
  type OrchestrationThreadShell,
  type VibeDeployWorkflowFile,
} from "@t3tools/contracts";
import { vi } from "vite-plus/test";
import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { migrationEntries, runMigrations } from "../persistence/Migrations.ts";
import { VibeStore, type VibeItemRecord } from "../persistence/Services/VibeStore.ts";
import { vibeReviewWorktreePath } from "./vibeGit.ts";
import { VIBE_PROMPT_START_STALL_MS, VibeBoards } from "./VibeBoards.ts";
import { VibeScheduler } from "./VibeScheduler.ts";
import {
  type World,
  getItem,
  gradeAndSettle,
  handInAndOpenReview,
  lastTurnStart,
  makeLayer,
  makeRepository,
  makeShell,
  model,
  newWorld,
  passingGrades,
  projectId,
  runGit,
  setUp,
  settleTurn,
  startItem,
  turnStarts,
} from "./VibeScheduler.test-fixture.ts";

describe("Vibe repository bootstrap", () => {
  for (const entry of ["open", "enable", "queue", "retry", "pickup", "start"] as const) {
    it.effect(
      "prepares a verifiable worktree on " + entry,
      () => {
        const world = newWorld();
        const scratch = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-bootstrap-")),
        );
        const root = NodePath.join(scratch, "project");
        world.workspaceRoot = root;
        const populate = () => {
          NodeFS.mkdirSync(root);
          NodeFS.writeFileSync(NodePath.join(root, "prior.md"), "previous work");
        };
        return Effect.gen(function* () {
          const boards = yield* setUp;
          const scheduler = yield* VibeScheduler;
          const create = () =>
            boards.createItem({
              projectId,
              title: "Check project",
              description: "[inspection] Read the file.",
            });
          let id: VibeItemId;
          if (entry === "retry") {
            // An older folder-only board, including its original chat and invalid verdict.
            const original = yield* startItem(world);
            id = original.itemId;
            const review = yield* handInAndOpenReview(world, id);
            yield* gradeAndSettle(world, review, passingGrades);
            assert.include((yield* getItem(id)).attention?.message ?? "", "No verifiable");
            populate();
            yield* boards.retryItem(id, "front");
            const queued = yield* getItem(id);
            assert.isNull(queued.workerThreadId);
            assert.isNull(queued.workspaceKind);
            assert.isNull(queued.submittedAt);
            assert.isNull(queued.activeReviewId);
          } else if (entry === "pickup" || entry === "start") {
            if (entry === "start") yield* boards.updateBoard({ projectId, autoDequeue: false });
            id = (yield* create()).itemId;
            populate();
            yield* boards.projectContext(projectId, { fresh: true });
            if (entry === "start") yield* boards.startItem(id);
          } else {
            populate();
            if (entry === "enable") {
              assert.strictEqual(runGit(root, ["init", "--initial-branch=trunk"]).exitCode, 0);
            }
            const read = Option.getOrThrow(
              yield* Stream.runHead(boards.boardStream(projectId, false)),
            );
            assert.isFalse(read.snapshot.usesWorktrees);
            if (entry === "open") {
              assert.isFalse(NodeFS.existsSync(NodePath.join(root, ".git")));
              const opened = Option.getOrThrow(
                yield* Stream.runHead(boards.boardStream(projectId, true)),
              );
              assert.isTrue(opened.snapshot.usesWorktrees);
              assert.strictEqual(opened.snapshot.baseBranch, "trunk");
            }
            if (entry === "enable") {
              const enabled = yield* boards.updateBoard({ projectId, status: "running" });
              assert.isTrue(enabled.usesWorktrees);
              assert.strictEqual(enabled.baseBranch, "trunk");
            }
            id = (yield* create()).itemId;
          }
          if (entry !== "pickup") assert.isTrue((yield* boards.snapshot(projectId)).usesWorktrees);
          yield* scheduler.drain;
          yield* scheduler.drain;
          const item = yield* getItem(id);
          assert.strictEqual(item.workspaceKind, "worktree", item.attention?.message);
          assert.strictEqual(item.baseBranch, "trunk");
          assert.ok(item.worktreePath);
          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(item.worktreePath, "prior.md"), "utf8"),
            "previous work",
          );
          assert.strictEqual(runGit(root, ["rev-list", "--count", "HEAD"]).stdout.trim(), "1");
          if (entry === "retry") {
            const review = yield* handInAndOpenReview(world, id);
            assert.strictEqual(
              review.reviewedCommit,
              runGit(root, ["rev-parse", "HEAD"]).stdout.trim(),
            );
            yield* gradeAndSettle(world, review, passingGrades);
            const result = yield* getItem(id);
            assert.include(["merging", "staged", "done"], result.status, result.attention?.message);
            assert.strictEqual(
              Option.getOrThrow(yield* boards.store.getReview(review.reviewId)).status,
              "passed",
            );
          }
        }).pipe(
          Effect.provide(makeLayer(world, { realGit: true })),
          Effect.ensuring(
            Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
          ),
        );
      },
      15000,
    );
  }
});

describe("Vibe repository selection", () => {
  it.effect(
    "previews and ships only the active repo, and auto-promotes migrated staged rows when relinking",
    () => {
      const world = newWorld();
      const scratch = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-staged-")),
      );
      const original = NodePath.join(scratch, "original");
      const sibling = NodePath.join(scratch, "sibling");
      world.workspaceRoot = original;
      makeRepository(original);
      makeRepository(sibling);
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const sql = yield* SqlClient.SqlClient;
        yield* boards.updateBoard({
          projectId,
          releaseApproval: "manual",
          autoReleaseReview: false,
        });
        const legacy = yield* startItem(world, "Legacy staged");
        yield* gradeAndSettle(
          world,
          yield* handInAndOpenReview(world, legacy.itemId),
          passingGrades,
        );
        yield* sql`UPDATE vibe_items SET repository_root = NULL WHERE item_id = ${legacy.itemId}`;

        yield* boards.updateBoard({ projectId, gitRepoPath: sibling });
        const current = yield* startItem(world, "Sibling release");
        yield* gradeAndSettle(
          world,
          yield* handInAndOpenReview(world, current.itemId),
          passingGrades,
        );
        const preview = yield* boards.releasePreview(projectId);
        assert.deepEqual(
          preview.stagedItems.map((item) => item.itemId),
          [current.itemId],
        );
        assert.strictEqual(preview.stagedInOtherRepositories, 1);
        const snapshot = yield* boards.snapshot(projectId);
        assert.strictEqual(
          snapshot.items.find((item) => item.itemId === legacy.itemId)?.repositoryRoot,
          original,
        );
        const shipped = yield* boards.shipRelease({
          projectId,
          repositoryRoot: sibling,
          itemIds: [current.itemId],
        });
        assert.strictEqual(shipped.shippedCount, 1);
        yield* boards.updateBoard({ projectId, releaseApproval: "auto" });
        assert.strictEqual((yield* getItem(legacy.itemId)).status, "ready-to-release");
        const relinked = yield* boards.updateBoard({ projectId, gitRepoPath: original });
        assert.strictEqual(
          relinked.items.find((item) => item.itemId === legacy.itemId)?.status,
          "merging",
        );
        assert.strictEqual(
          relinked.recentReleases.find((entry) => entry.itemIds.includes(legacy.itemId))
            ?.autoApproved,
          true,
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
    "migrates legacy shipping and queued approvals while monitoring an already-running provider",
    () => {
      const world = newWorld();
      return Effect.gen(function* () {
        const legacyMigrationId = 122;
        yield* runMigrations({ toMigrationInclusive: legacyMigrationId });
        const boards = yield* VibeBoards;
        const store = yield* VibeStore;
        const sql = yield* SqlClient.SqlClient;
        const scheduler = yield* VibeScheduler;
        const now = "2026-06-01T12:00:00.000Z";
        yield* TestClock.setTime(Date.parse(now));
        yield* sql`
          INSERT INTO vibe_boards (
            project_id, status, max_concurrent_agents, target_grade, max_review_rounds,
            deploy_mode, deploy_prompt, created_at, updated_at
          ) VALUES (
            ${projectId}, 'running', 1, 'A', 6,
            'auto', 'Deploy this release', ${now}, ${now}
          )
        `;
        const insertLegacy = (
          id: string,
          status: "shipping" | "shipped",
          extra: {
            readonly deployStatus?: string | null;
            readonly deployThreadId?: string | null;
            readonly deployPromptMessageId?: string | null;
            readonly deployPromptDispatchedAt?: string | null;
          } = {},
        ) => sql`
          INSERT INTO vibe_releases (
            release_id, project_id, base_branch, status, auto_approved,
            item_ids_json, item_titles_json, landed_commits_json,
            created_at, shipped_at, deploy_status, deploy_thread_id,
            deploy_prompt_message_id, deploy_prompt_dispatched_at
          ) VALUES (
            ${id}, ${projectId}, 'main', ${status}, 0,
            '[]', '[]', '[]',
            ${now}, ${status === "shipped" ? now : null},
            ${extra.deployStatus ?? null}, ${extra.deployThreadId ?? null},
            ${extra.deployPromptMessageId ?? null}, ${extra.deployPromptDispatchedAt ?? null}
          )
        `;
        const shipping = { releaseId: VibeReleaseId.make("legacy-shipping") };
        const queued = { releaseId: VibeReleaseId.make("legacy-queued") };
        const running = { releaseId: VibeReleaseId.make("legacy-running") };
        const stale = { releaseId: VibeReleaseId.make("legacy-stale-running") };
        const threadId = ThreadId.make("vibe-deploy:legacy-active");
        const staleThreadId = ThreadId.make("vibe-deploy:legacy-absent");
        yield* insertLegacy(shipping.releaseId, "shipping");
        yield* insertLegacy(queued.releaseId, "shipped", { deployStatus: "queued" });
        yield* insertLegacy(running.releaseId, "shipped", {
          deployStatus: "running",
          deployThreadId: threadId,
          deployPromptMessageId: MessageId.make("legacy-prompt"),
          deployPromptDispatchedAt: now,
        });
        yield* insertLegacy(stale.releaseId, "shipped", {
          deployStatus: "running",
          deployThreadId: staleThreadId,
        });
        world.shells.set(threadId, {
          ...makeShell({
            type: "thread.create",
            commandId: "active-legacy-deploy" as never,
            threadId,
            projectId,
            title: "Legacy deploy",
            createdAt: now,
            modelSelection: model,
            runtimeMode: "full-access",
            interactionMode: "agent",
            branch: null,
            worktreePath: null,
          }),
          latestTurn: { state: "running" } as NonNullable<OrchestrationThreadShell["latestTurn"]>,
        });
        // The migrator runs by id; migrationEntries is not declared in id order.
        assert.deepStrictEqual(
          yield* runMigrations(),
          migrationEntries
            .filter(([id]) => id > legacyMigrationId)
            .map(([id, name]) => [id, name] as const)
            .toSorted(([left], [right]) => left - right),
        );
        yield* scheduler.drain;
        const status = (id: VibeReleaseId) =>
          store
            .getRelease(id)
            .pipe(Effect.map((release) => Option.getOrThrow(release).deployStatus));
        assert.strictEqual(yield* status(shipping.releaseId), "approval-required");
        assert.strictEqual(yield* status(queued.releaseId), "approval-required");
        assert.strictEqual(yield* status(stale.releaseId), "approval-required");
        assert.strictEqual(yield* status(running.releaseId), "running");
        assert.lengthOf(turnStarts(world), 0);
        yield* boards.submitDeployResult({
          threadId,
          status: "succeeded",
          summary: "Original provider finished.",
        });
        assert.strictEqual(yield* status(running.releaseId), "succeeded");
      }).pipe(Effect.provide(makeLayer(world)));
    },
  );

  it.effect(
    "disarms pending automatic deploys by release, Manual, or clearing instructions",
    () => {
      const world = newWorld();
      const repo = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-disarm-")),
      );
      makeRepository(repo);
      world.workspaceRoot = repo;
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        for (const cancel of ["release", "manual", "instructions"] as const) {
          yield* boards.updateBoard({
            projectId,
            releaseApproval: "manual",
            deployMode: "auto",
            deployPrompt: "Deploy approved work",
            autoReleaseReview: false,
          });
          const item = yield* startItem(world, `Confirm cancellation by ${cancel}`);
          NodeFS.writeFileSync(
            NodePath.join(item.worktreePath!, "app.txt"),
            `release for ${cancel}\n`,
          );
          const review = yield* handInAndOpenReview(world, item.itemId);
          yield* gradeAndSettle(world, review, passingGrades);
          const { releaseId } = yield* boards.shipRelease({ projectId });
          const inHistory = () =>
            boards
              .snapshot(projectId)
              .pipe(
                Effect.map((snapshot) =>
                  snapshot.recentReleases.find((entry) => entry.releaseId === releaseId),
                ),
              );
          assert.strictEqual((yield* inHistory())?.pendingAutoDeploy, true);
          if (cancel === "release") yield* boards.deployRelease({ releaseId, cancelPending: true });
          if (cancel === "manual")
            yield* boards.updateBoard({
              projectId,
              deployMode: "manual",
              expectedWorkspaceRoot: repo,
            });
          if (cancel === "instructions")
            yield* boards.updateBoard({
              projectId,
              deployPrompt: null,
              expectedWorkspaceRoot: repo,
            });
          assert.strictEqual((yield* inHistory())?.pendingAutoDeploy, false);
          yield* scheduler.drain;
          yield* scheduler.drain;
          const landed = yield* inHistory();
          assert.strictEqual(landed?.status, "shipped");
          assert.isNull(landed?.deployStatus);
          assert.isNull(landed?.deployThreadId);
        }
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(repo, { force: true, recursive: true }))),
      );
    },
  );

  it.effect(
    "preserves queued deploy instructions and rejects directory replacement or a workflow escape on retry",
    () => {
      const world = newWorld();
      const scratch = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-deploy-identity-")),
      );
      const deployRoot = NodePath.join(scratch, "deploy");
      const other = NodePath.join(scratch, "other");
      NodeFS.mkdirSync(deployRoot);
      NodeFS.mkdirSync(other);
      world.workspaceRoot = scratch;
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        yield* boards.updateBoard({
          projectId,
          deployWorkspacePath: deployRoot,
          deployPrompt: "Approved instructions",
          deployWorkflowFiles: ["deploy.sh" as VibeDeployWorkflowFile],
          status: "paused",
        });
        const queued = yield* boards.deployRelease({ projectId, workspaceRoot: deployRoot });
        yield* boards.updateBoard({ projectId, deployPrompt: "Edited after approval" });
        yield* boards.updateBoard({
          projectId,
          deployWorkspacePath: other,
          deployPrompt: "Other folder",
          status: "running",
        });
        yield* scheduler.drain;
        const launched = lastTurnStart(world);
        assert.include(launched.message.text, "Approved instructions");
        assert.notInclude(launched.message.text, "Edited after approval");
        assert.notInclude(launched.message.text, "Other folder");
        assert.strictEqual(world.shells.get(launched.threadId)?.worktreePath, deployRoot);

        NodeFS.symlinkSync(
          NodePath.join(other, "unsafe.sh"),
          NodePath.join(deployRoot, "deploy.sh"),
        );
        NodeFS.writeFileSync(NodePath.join(other, "unsafe.sh"), "outside");
        yield* TestClock.adjust(Duration.millis(VIBE_PROMPT_START_STALL_MS + 1));
        yield* scheduler.drain;
        const failed = (yield* boards.snapshot(projectId)).recentReleases.find(
          (entry) => entry.releaseId === queued.releaseId,
        );
        assert.strictEqual(failed?.deployStatus, "failed");
        assert.include(failed?.deployError ?? "", "outside the working directory");
        assert.strictEqual(
          turnStarts(world).filter((turn) => turn.threadId === launched.threadId).length,
          1,
        );
        NodeFS.unlinkSync(NodePath.join(deployRoot, "deploy.sh"));

        yield* boards.updateBoard({ projectId, deployWorkspacePath: deployRoot, status: "paused" });
        const pending = yield* boards.deployRelease({ projectId, workspaceRoot: deployRoot });
        NodeFS.renameSync(deployRoot, NodePath.join(scratch, "moved"));
        NodeFS.symlinkSync(other, deployRoot);
        yield* boards.updateBoard({ projectId, status: "running" });
        yield* scheduler.drain;
        const rejected = (yield* boards.snapshot(projectId)).recentReleases.find(
          (entry) => entry.releaseId === pending.releaseId,
        );
        assert.strictEqual(rejected?.deployStatus, "failed");
        assert.isNull(rejected?.deployThreadId);
        assert.include(rejected?.deployError ?? "", "changed identity");
      }).pipe(
        Effect.provide(makeLayer(world)),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "keeps deploying after a restart renumbers the disk, and still refuses a replaced directory",
    () => {
      const world = newWorld();
      const scratch = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-deploy-restart-")),
      );
      const deployRoot = NodePath.join(scratch, "deploy");
      const dotGit = NodePath.join(deployRoot, ".git");
      NodeFS.mkdirSync(dotGit, { recursive: true });
      world.workspaceRoot = scratch;
      // The format saved before creation times, with the device number from before a restart.
      const beforeRestart = [deployRoot, dotGit]
        .map((path) => NodeFS.lstatSync(path, { bigint: true }))
        .map((stat) => `${stat.dev + 2n}:${stat.ino}`)
        .join(":");
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        const sql = yield* SqlClient.SqlClient;
        const saveSetting = (identity: string | null) =>
          sql`UPDATE vibe_workspace_settings
            SET settings_json = json_set(settings_json, '$.deployIdentity', ${identity})
            WHERE root = ${deployRoot}`;
        const saveApproval = (releaseId: VibeReleaseId) =>
          sql`UPDATE vibe_releases SET workspace_identity = ${beforeRestart},
            deploy_execution_json = json_set(deploy_execution_json, '$.identity', ${beforeRestart})
            WHERE release_id = ${releaseId}`;
        const release = (releaseId: VibeReleaseId) =>
          store.getRelease(releaseId).pipe(Effect.map(Option.getOrThrow));
        yield* boards.updateBoard({
          projectId,
          deployWorkspacePath: deployRoot,
          deployPrompt: "Approved instructions",
          status: "paused",
        });

        // A saved setting still approves the deploy.
        yield* saveSetting(beforeRestart);
        const { releaseId } = yield* boards.deployRelease({ projectId, workspaceRoot: deployRoot });
        assert.strictEqual((yield* release(releaseId)).deployStatus, "queued");

        // An approval that was already waiting still launches.
        yield* saveApproval(releaseId);
        yield* boards.updateBoard({ projectId, status: "running" });
        yield* scheduler.drain;
        assert.strictEqual((yield* release(releaseId)).deployStatus, "running");
        assert.lengthOf(turnStarts(world), 1);
        yield* boards.updateBoard({ projectId, status: "paused" });

        // A release that failed with the original error can be retried.
        const failRelease = sql`UPDATE vibe_releases SET deploy_status = 'failed',
          deploy_error = 'The deploy directory is unavailable or has changed.',
          deploy_execution_json = NULL, deploy_thread_id = NULL,
          workspace_identity = ${beforeRestart}
          WHERE release_id = ${releaseId}`;
        yield* failRelease;
        yield* boards.deployRelease({ releaseId });
        const retried = yield* release(releaseId);
        assert.strictEqual(retried.deployStatus, "queued");
        assert.isNull(retried.deployError);
        assert.notStrictEqual(retried.workspaceIdentity, beforeRestart);

        // Rename the originals aside: a deleted inode could be reused for the replacement.
        const aside = NodePath.join(scratch, "aside");
        const replacements = [
          {
            name: "folder",
            swap: () => {
              NodeFS.renameSync(deployRoot, aside);
              NodeFS.mkdirSync(deployRoot);
              NodeFS.renameSync(NodePath.join(aside, ".git"), dotGit);
            },
            restore: () => {
              NodeFS.renameSync(dotGit, NodePath.join(aside, ".git"));
              NodeFS.rmdirSync(deployRoot);
              NodeFS.renameSync(aside, deployRoot);
            },
          },
          {
            name: ".git",
            swap: () => {
              NodeFS.renameSync(dotGit, aside);
              NodeFS.mkdirSync(dotGit);
            },
            restore: () => {
              NodeFS.rmdirSync(dotGit);
              NodeFS.renameSync(aside, dotGit);
            },
          },
        ];
        for (const { name, swap, restore } of replacements) {
          yield* failRelease;
          yield* saveSetting(beforeRestart);
          const pending = yield* boards.deployRelease({ projectId, workspaceRoot: deployRoot });
          yield* saveApproval(pending.releaseId);
          swap();
          const started = turnStarts(world).length;
          yield* boards.updateBoard({ projectId, status: "running" });
          yield* scheduler.drain;
          yield* boards.updateBoard({ projectId, status: "paused" });
          const refused = yield* release(pending.releaseId);
          assert.strictEqual(refused.deployStatus, "failed", name);
          assert.include(refused.deployError ?? "", "changed identity", name);
          assert.lengthOf(turnStarts(world), started, name);

          const setting = yield* Effect.flip(
            boards.deployRelease({ projectId, workspaceRoot: deployRoot }),
          );
          assert.include(setting.message, "unavailable or has changed", name);
          yield* saveSetting(null);
          const retry = yield* Effect.flip(boards.deployRelease({ releaseId }));
          assert.include(retry.message, "moved or been replaced", name);
          restore();
        }
      }).pipe(
        Effect.provide(makeLayer(world)),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "discovers, releases, and deploys a nested repo while preserving existing checkouts across switches",
    () => {
      const world = newWorld();
      const scratch = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-link-")),
      );
      const projectRoot = NodePath.join(scratch, "project");
      const nested = NodePath.join(projectRoot, "app");
      const directoryInsideRepo = NodePath.join(nested, "src");
      const sibling = NodePath.join(scratch, "sibling");
      world.workspaceRoot = projectRoot;

      const git = (cwd: string, ...args: string[]) => {
        const result = runGit(cwd, args);
        if (result.exitCode !== 0) throw new Error(result.stderr);
        return result.stdout.trim();
      };
      for (const [path, branch] of [
        [nested, "main"],
        [sibling, "stable"],
      ] as const) {
        NodeFS.mkdirSync(path, { recursive: true });
        git(path, "init", "--initial-branch=" + branch);
        git(path, "config", "user.name", "Test Author");
        git(path, "config", "user.email", "work@example.com");
        git(path, "config", "commit.gpgsign", "false");
        NodeFS.mkdirSync(NodePath.join(path, "src"));
        NodeFS.writeFileSync(NodePath.join(path, "src", "app.txt"), "initial");
        git(path, "add", ".");
        git(path, "commit", "-m", "Initial");
      }
      git(nested, "branch", "release");
      const siblingHead = git(sibling, "rev-parse", "HEAD");
      const unborn = NodePath.join(scratch, "empty");
      NodeFS.mkdirSync(unborn);
      git(unborn, "init", "--initial-branch=main");

      return Effect.gen(function* () {
        const boards = yield* setUp;
        const scheduler = yield* VibeScheduler;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO projection_projects
            (project_id, title, workspace_root, scripts_json, created_at, updated_at)
          VALUES ('adjacent-project', 'Adjacent project', ${sibling}, '[]',
            '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
        `;
        const original = yield* boards.releasePreview(projectId);
        assert.isFalse(original.usesWorktrees);
        assert.deepEqual(yield* boards.repositorySuggestions(projectId), [nested, sibling]);

        for (const [path, message] of [
          ["missing", "does not exist"],
          [".", "not inside a Git work tree"],
          [unborn, "no commits"],
        ] as const) {
          const invalid = yield* boards
            .updateBoard({ projectId, gitRepoPath: path })
            .pipe(Effect.result);
          assert.strictEqual(invalid._tag, "Failure");
          if (invalid._tag === "Failure") assert.include(invalid.failure.detail, message);
        }
        git(sibling, "switch", "--detach");
        const detached = yield* boards
          .updateBoard({ projectId, gitRepoPath: sibling })
          .pipe(Effect.result);
        assert.strictEqual(detached._tag, "Failure");
        if (detached._tag === "Failure") assert.include(detached.failure.detail, "detached HEAD");
        git(sibling, "switch", "stable");

        const selected = yield* boards.updateBoard({
          projectId,
          gitRepoPath: "./app/src",
          releaseApproval: "manual",
          autoReleaseReview: false,
        });
        assert.isTrue(selected.usesWorktrees);
        assert.strictEqual(selected.board.gitRepoPath, directoryInsideRepo);
        assert.strictEqual(selected.workspaceRoot, nested);
        assert.deepEqual(selected.availableBranches, ["main", "release"]);
        git(nested, "switch", "--detach");
        const fresh = yield* boards.releasePreview(projectId);
        assert.strictEqual(fresh.gitRepoPath, directoryInsideRepo);
        assert.isNull(fresh.repositoryRoot);
        assert.isNull(fresh.baseBranch);
        assert.include(fresh.gitDetectionReason ?? "", "detached HEAD");
        const reset = yield* boards.updateBoard({
          projectId,
          gitRepoPath: null,
          expectedGitRepoPath: directoryInsideRepo,
        });
        assert.isFalse(reset.usesWorktrees);
        assert.isNull(reset.board.gitRepoPath);
        const staleReset = yield* boards
          .updateBoard({
            projectId,
            gitRepoPath: null,
            expectedGitRepoPath: directoryInsideRepo,
          })
          .pipe(Effect.flip);
        assert.include(staleReset.detail, "saved repository selection changed");
        git(nested, "switch", "main");
        yield* boards.updateBoard({
          projectId,
          gitRepoPath: "./app/src",
          expectedGitRepoPath: null,
        });

        NodeFS.symlinkSync(scratch, NodePath.join(nested, "escape"));
        const escaped = yield* boards
          .updateBoard({
            projectId,
            deployWorkflowFiles: ["escape/missing.yml" as VibeDeployWorkflowFile],
          })
          .pipe(Effect.result);
        assert.strictEqual(escaped._tag, "Failure");
        if (escaped._tag === "Failure")
          assert.include(escaped.failure.detail, "outside the working directory");
        NodeFS.unlinkSync(NodePath.join(nested, "escape"));
        yield* boards.updateBoard({
          projectId,
          deployMode: "auto",
          deployWorkflowFiles: ["src/app.txt" as VibeDeployWorkflowFile],
        });

        const item = yield* startItem(world, "Build in linked repository");
        assert.strictEqual(item.repositoryRoot, nested);
        assert.ok(item.worktreePath);
        NodeFS.writeFileSync(NodePath.join(item.worktreePath, "src", "app.txt"), "released");
        const review = yield* handInAndOpenReview(world, item.itemId);
        assert.strictEqual(
          world.shells.get(review.reviewerThreadId)?.worktreePath,
          vibeReviewWorktreePath(item.worktreePath, item.itemId),
        );
        yield* gradeAndSettle(world, review, passingGrades);
        const preview = yield* boards.releasePreview(projectId);
        assert.strictEqual(preview.repositoryRoot, nested);
        assert.strictEqual(preview.gitRepoPath, directoryInsideRepo);
        assert.include(preview.stagedItems[0]?.diff, "+released");

        const another = yield* boards.updateBoard({ projectId, gitRepoPath: "../sibling" });
        assert.strictEqual(another.repositoryRoot, sibling);
        assert.deepEqual(another.availableBranches, ["stable"]);
        const otherPreview = yield* boards.releasePreview(projectId);
        assert.lengthOf(otherPreview.stagedItems, 0);
        assert.strictEqual(otherPreview.stagedInOtherRepositories, 1);
        assert.include(otherPreview.repositorySuggestions ?? [], nested);
        const crossRepo = yield* boards
          .shipRelease({ projectId, itemIds: [item.itemId] })
          .pipe(Effect.result);
        assert.strictEqual(crossRepo._tag, "Failure");

        const siblingItem = yield* startItem(world, "Build in sibling repository");
        assert.strictEqual(siblingItem.repositoryRoot, sibling);
        assert.ok(siblingItem.worktreePath);
        assert.strictEqual(git(siblingItem.worktreePath, "rev-parse", "HEAD"), siblingHead);

        yield* boards.updateBoard({ projectId, gitRepoPath: nested });
        const shipped = yield* boards.shipRelease({
          projectId,
          itemIds: [item.itemId],
          targetBranch: "release",
        });
        const cleared = yield* boards.updateBoard({ projectId, gitRepoPath: null });
        assert.isFalse(cleared.usesWorktrees);
        assert.isNull(cleared.board.gitRepoPath);
        assert.isNull(cleared.board.targetBranch);
        assert.strictEqual(cleared.workspaceRoot, projectRoot);
        yield* boards.updateBoard({
          projectId,
          gitRepoPath: sibling,
          deployPrompt: "B instructions only",
        });
        // First drain lands the merge and queues auto-deploy; second drain launches Deploy Agent.
        yield* scheduler.drain;
        yield* scheduler.drain;
        const done = yield* getItem(item.itemId);
        assert.strictEqual(done.status, "done");
        assert.strictEqual(git(nested, "show", "release:src/app.txt"), "released");
        assert.strictEqual(git(nested, "show", "main:src/app.txt"), "initial");
        assert.strictEqual(git(sibling, "rev-parse", "HEAD"), siblingHead);
        // Auto-deploy reserves the checkout until its result is recorded.
        assert.isTrue(NodeFS.existsSync(item.worktreePath));
        const deployment = (yield* boards.snapshot(projectId)).recentReleases.find(
          (entry) => entry.releaseId === shipped.releaseId,
        );
        assert.ok(deployment?.deployThreadId);
        assert.strictEqual(world.shells.get(deployment.deployThreadId)?.worktreePath, nested);
        assert.include(lastTurnStart(world).message.text, nested);
        assert.include(lastTurnStart(world).message.text, "src/app.txt");
        assert.notInclude(lastTurnStart(world).message.text, "B instructions only");
        yield* boards.submitDeployResult({
          threadId: deployment.deployThreadId,
          status: "succeeded",
          summary: "Verified.",
        });

        yield* boards.retireDoneWorktrees();
        assert.isFalse(NodeFS.existsSync(item.worktreePath));
        const deployFolder = NodePath.join(scratch, "folder-deploy");
        NodeFS.mkdirSync(deployFolder);
        const restored = yield* boards.updateBoard({ projectId, gitRepoPath: nested });
        assert.strictEqual(restored.board.targetBranch, "release");
        assert.deepEqual(restored.board.deployWorkflowFiles, ["src/app.txt"]);
        yield* boards.updateBoard({ projectId, deployWorkspacePath: "../folder-deploy" });
        const stale = yield* boards
          .updateBoard({
            projectId,
            expectedWorkspaceRoot: nested,
            deployPrompt: "Stale browser draft",
          })
          .pipe(Effect.result);
        assert.strictEqual(stale._tag, "Failure");
        yield* boards.updateBoard({
          projectId,
          expectedWorkspaceRoot: deployFolder,
          deployWorkflowFiles: [],
          deployPrompt: "Run workspace check.",
        });
        const folderDeploy = yield* boards.deployRelease({
          projectId,
          workspaceRoot: deployFolder,
        });
        assert.strictEqual(folderDeploy.workspaceRoot, deployFolder);
        assert.isNull(folderDeploy.baseBranch);
        yield* scheduler.drain;
        assert.include(
          lastTurnStart(world).message.text,
          "A workspace deployment has been requested",
        );
        assert.include(lastTurnStart(world).message.text, deployFolder);
        git(nested, "switch", "--detach");
        const changed = yield* boards.updateBoard({
          projectId,
          expectedRepositoryRoot: null,
          gitRepoPath: sibling,
        });
        assert.strictEqual(changed.repositoryRoot, sibling);
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "isolates deploy recovery by repository, keeps standalone failures manual, and enriches overflow held releases",
    () => {
      const world = newWorld();
      const scratch = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-recovery-iso-")),
      );
      const repoA = NodePath.join(scratch, "repo-a");
      const repoB = NodePath.join(scratch, "repo-b");
      const deployFolder = NodePath.join(scratch, "deploy-folder");
      NodeFS.mkdirSync(deployFolder, { recursive: true });
      makeRepository(repoA);
      makeRepository(repoB);
      world.workspaceRoot = scratch;
      return Effect.gen(function* () {
        const boards = yield* setUp;
        const store = yield* VibeStore;
        const scheduler = yield* VibeScheduler;

        // Link Repo A as Release repo and configure deployFolder as standalone deploy directory.
        yield* boards.updateBoard({
          projectId,
          gitRepoPath: repoA,
          releaseApproval: "manual",
          autoReleaseReview: false,
          deployMode: "auto",
          deployPrompt: "Deploy Repo A",
        });
        yield* boards.updateBoard({
          projectId,
          deployWorkspacePath: deployFolder,
          deployPrompt: "Deploy static folder",
        });

        // 1. Failed standalone workspace deploy on a Git-linked board must NOT borrow Repo A's branch.
        const standalone = yield* boards.deployRelease({
          projectId,
          workspaceRoot: deployFolder,
        });
        yield* scheduler.drain;
        const standaloneThread = (yield* store.getRelease(standalone.releaseId)).pipe(
          Option.getOrThrow,
        ).deployThreadId;
        assert.ok(standaloneThread);
        yield* boards.submitDeployResult({
          threadId: standaloneThread,
          status: "failed",
          summary: "Folder upload failed.",
          error: "Permission denied",
        });
        const standaloneRecovery = (yield* boards.snapshot(projectId)).items.find(
          (item) => item.deployRecovery?.releaseId === standalone.releaseId,
        );
        assert.ok(standaloneRecovery);
        assert.strictEqual(standaloneRecovery.status, "needs-you");
        assert.strictEqual(standaloneRecovery.deployRecovery?.manual, true);
        assert.isNull(standaloneRecovery.deployRecovery?.targetBranch);
        assert.strictEqual(standaloneRecovery.repositoryRoot, deployFolder);
        // Abandon the standalone failure so the board is unblocked for Repo A.
        yield* boards.deleteItem(standaloneRecovery.itemId, { abandonDeploy: true });

        // 2. Ship a release in Repo A, then switch board to Repo B before Repo A's deploy fails.
        yield* boards.updateBoard({ projectId, deployWorkspacePath: null });
        const item = yield* startItem(world, "Repo A feature");
        NodeFS.writeFileSync(NodePath.join(item.worktreePath!, "a.txt"), "hello\n");
        const review = yield* handInAndOpenReview(world, item.itemId);
        yield* gradeAndSettle(world, review, passingGrades);
        const shipped = yield* boards.shipRelease({ projectId, itemIds: [item.itemId] });
        yield* scheduler.drain;
        yield* scheduler.drain;
        const deployThreadA = (yield* store.getRelease(shipped.releaseId)).pipe(
          Option.getOrThrow,
        ).deployThreadId;
        assert.ok(deployThreadA);

        yield* boards.updateBoard({ projectId, gitRepoPath: repoB });
        yield* boards.submitDeployResult({
          threadId: deployThreadA,
          status: "failed",
          summary: "Repo A deploy failed.",
          error: "Exit code 1",
        });

        // Scheduler runs while board points at Repo B -> recovery item must NOT create a worktree in Repo B.
        yield* scheduler.drain;
        const recoveryA = (yield* boards.snapshot(projectId)).items.find(
          (entry) => entry.deployRecovery?.releaseId === shipped.releaseId,
        );
        assert.ok(recoveryA);
        assert.strictEqual(recoveryA.status, "needs-you");
        assert.strictEqual(recoveryA.repositoryRoot, repoA);
        assert.isNull(recoveryA.worktreePath);
        assert.include(recoveryA.attention?.message ?? "", "Select the failed deploy's repository");

        // 3. Overflow held release (>20 newer releases) still gets enriched deployConfigured & workspaceRoot.
        for (let i = 0; i < 20; i += 1) {
          const ts = `2027-01-01T00:00:${String(i).padStart(2, "0")}.000Z`;
          yield* store.insertRelease({
            releaseId: VibeReleaseId.make(`overflow-newer-${i}`),
            projectId,
            workspaceRoot: repoB,
            baseBranch: "main",
            releaseVersion: null,
            status: "shipped",
            autoApproved: false,
            itemIds: [],
            itemTitles: [],
            landedCommits: [],
            createdAt: ts,
            shippedAt: ts,
            deployStatus: "succeeded",
            deployThreadId: null,
            deploySummary: null,
            deployError: null,
            deployStartedAt: null,
            deployCompletedAt: ts,
            deployFailureAcknowledgedAt: null,
            deployPromptMessageId: null,
            deployPromptDispatchedAt: null,
            deployPromptAttempts: NonNegativeInt.make(0),
            deployNudgedAt: null,
          });
        }
        const overflowSnap = yield* boards.snapshot(projectId);
        const heldEntry = overflowSnap.recentReleases.find(
          (entry) => entry.releaseId === shipped.releaseId,
        );
        assert.ok(heldEntry);
        assert.strictEqual(heldEntry.workspaceRoot, repoA);
        assert.strictEqual(heldEntry.deployConfigured, true);
        // Compaction keeps one item id so clients distinguish a release of items from a workspace deploy.
        assert.lengthOf(heldEntry.itemIds, 1);
        assert.deepStrictEqual(heldEntry.itemTitles, []);
        assert.deepStrictEqual(heldEntry.landedCommits, []);
      }).pipe(
        Effect.provide(makeLayer(world, { realGit: true })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true })),
        ),
      );
    },
  );
});

describe("Vibe project lookups in a scheduler pass", () => {
  /** One pass later than Vibe remembers a repository check for. */
  const pastDetectionCache = TestClock.adjust(Duration.seconds(31));

  /** Counts what a pass reads: project rows, folders on disk, and Git calls by folder. */
  const countLookups = (world: World) => {
    const projects: Array<ProjectId> = [];
    const folders: Array<string> = [];
    const git: Array<string> = [];
    const realpath = NodeFS.promises.realpath;
    const spy = vi.spyOn(NodeFS.promises, "realpath").mockImplementation((async (path: string) => {
      folders.push(path);
      return realpath(path);
    }) as never);
    NodeModule.syncBuiltinESMExports();
    world.onProjectRead = (id) => void projects.push(id);
    world.onGitExecute = ({ cwd }) => Effect.sync(() => void git.push(cwd));
    return {
      projects,
      folders,
      git,
      reset: Effect.sync(() => {
        for (const list of [projects, folders, git]) list.length = 0;
      }),
      restore: Effect.sync(() => {
        spy.mockRestore();
        NodeModule.syncBuiltinESMExports();
        world.onProjectRead = undefined;
        world.onGitExecute = undefined;
      }),
    };
  };

  const withProjects = <A, E>(
    names: ReadonlyArray<string>,
    body: (
      world: World,
      others: ReadonlyArray<{ readonly id: ProjectId; readonly folder: string }>,
    ) => Effect.Effect<A, E, VibeBoards | VibeScheduler | VibeStore | SqlClient.SqlClient>,
  ) => {
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-lookups-")),
    );
    const world = newWorld();
    world.workspaceRoot = NodePath.join(root, "app");
    makeRepository(world.workspaceRoot);
    const others = names.map((name) => {
      const folder = NodePath.join(root, name);
      makeRepository(folder);
      return { id: ProjectId.make(`project-${name}`), folder };
    });
    world.otherProjects = new Map(others.map(({ id, folder }) => [id, folder]));
    return setUp.pipe(
      Effect.andThen(body(world, others)),
      Effect.provide(
        makeLayer(world, { realGit: true, worktreesDir: NodePath.join(root, "worktrees") }),
      ),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true }))),
    );
  };

  /** Fills every agent slot on the computer with items of `project` whose chats already run. */
  const fillEverySlot = Effect.fn("test.fillEverySlot")(function* (
    template: VibeItemRecord,
    project: ProjectId,
  ) {
    const store = yield* VibeStore;
    for (let index = 0; index < VIBE_MAX_CONCURRENT_AGENTS_GLOBAL; index++) {
      const itemId = VibeItemId.make(`holder-${index}`);
      yield* store.insertItem({
        ...template,
        itemId,
        projectId: project,
        status: "working",
        workerThreadId: ThreadId.make(`${VIBE_WORKER_THREAD_ID_PREFIX}${itemId}`),
        promptMessageId: MessageId.make(`prompt-${index}`),
      });
    }
  });

  it.effect("does not look at boards with nothing to start or finish", () =>
    withProjects(["idle", "paused", "removed"], (world, [idle, paused, removed]) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        for (const { id } of [idle!, paused!, removed!]) yield* boards.ensureBoard(id);
        // A due schedule and a queued item on a paused board wait for the owner.
        yield* boards.createItem({ projectId: paused!.id, title: "Queued", description: "" });
        yield* boards.createItem({
          projectId: paused!.id,
          title: "Nightly",
          description: "",
          schedule: { kind: "interval", everyMinutes: 1, timezone: "UTC" },
        });
        yield* boards.updateBoard({ projectId: paused!.id, status: "paused" });
        world.otherProjects!.delete(removed!.id);
        yield* scheduler.drain;
        yield* TestClock.adjust(Duration.minutes(2));

        const seen = countLookups(world);
        yield* scheduler.drain.pipe(Effect.ensuring(seen.restore));
        assert.deepStrictEqual(seen.projects, []);
        assert.deepStrictEqual(seen.folders, []);
        assert.deepStrictEqual(seen.git, []);

        // Resuming the board is news, so the next pass picks its work up.
        yield* boards.updateBoard({ projectId: paused!.id, status: "running" });
        yield* scheduler.drain;
        const items = yield* (yield* VibeStore).listItems(paused!.id);
        assert.lengthOf(
          items.filter((item) => item.status === "working"),
          1,
        );
      }),
    ),
  );

  it.effect("takes a slot from another board when only the computer is full", () =>
    withProjects(["busy"], (world, [busy]) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({ projectId: busy!.id, maxConcurrentAgents: 32 });
        const seed = yield* boards.createItem({
          projectId: busy!.id,
          title: "Seed",
          description: "",
        });
        yield* scheduler.drain; // claim + chat
        yield* scheduler.drain; // first prompt
        const template = yield* getItem(seed.itemId);
        yield* store.saveItem({ ...template, status: "done" });
        yield* fillEverySlot(template, busy!.id);
        const chat = world.shells.get(template.workerThreadId!)!;
        for (const { workerThreadId } of yield* store.listProjectItemsByStatus(busy!.id, [
          "working",
        ]))
          world.shells.set(workerThreadId!, { ...chat, id: workerThreadId! });
        const ordinary = yield* boards.createItem({
          projectId,
          title: "Ordinary",
          description: "",
        });
        const urgent = yield* boards.createItem({
          projectId,
          title: "Urgent",
          description: "",
          priorityResourceAllocation: true,
        });
        const status = (itemId: VibeItemId) => Effect.map(getItem(itemId), (item) => item.status);

        // Running Manual-dequeue worktree boards can be preempted across boards because
        // displaced holders record preemptedAt so they resume automatically once capacity is free.
        yield* boards.updateBoard({ projectId: busy!.id, autoDequeue: false });
        yield* scheduler.drain;
        assert.strictEqual(yield* status(urgent.itemId), "working");
        assert.strictEqual(yield* status(ordinary.itemId), "queued");
        const displaced = yield* store.listProjectItemsByStatus(busy!.id, ["queued"]);
        assert.lengthOf(displaced, 1);
        assert.ok(displaced[0]!.preemptedAt);
      }),
    ),
  );

  it.effect("gives the one slot that can be freed to the blocker whose hold is older", () =>
    withProjects(["busy", "rival"], (world, [busy, rival]) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({ projectId: busy!.id, maxConcurrentAgents: 32 });
        const seed = yield* boards.createItem({
          projectId: busy!.id,
          title: "Seed",
          description: "",
        });
        yield* scheduler.drain; // claim + chat
        yield* scheduler.drain; // first prompt
        const template = yield* getItem(seed.itemId);
        yield* store.saveItem({ ...template, status: "done" });
        yield* fillEverySlot(template, busy!.id);
        const chat = world.shells.get(template.workerThreadId!)!;
        for (const holder of yield* store.listProjectItemsByStatus(busy!.id, ["working"])) {
          world.shells.set(holder.workerThreadId!, { ...chat, id: holder.workerThreadId! });
          // Its release already has these, so only one of them may be paused.
          if (holder.itemId !== "holder-0")
            yield* store.saveItem({
              ...holder,
              releaseThreadId: ThreadId.make(`vibe-release:${holder.itemId}`),
            });
        }
        const queueBlocker = (project: ProjectId, title: string, since: string) =>
          Effect.gen(function* () {
            const { itemId } = yield* boards.createItem({
              projectId: project,
              title,
              description: "",
            });
            yield* store.saveItem({
              ...(yield* getItem(itemId)),
              mergePriority: true,
              mergeResolution: {
                source: "release-kickback",
                targetBranch: "main",
                conflictFiles: [],
                reviewedCommit: null,
                detail: "Fix the check.",
                since,
              },
            });
            return itemId;
          });
        const newer = yield* queueBlocker(projectId, "Newer", "2026-06-01T11:00:00.000Z");
        const older = yield* queueBlocker(rival!.id, "Older", "2026-06-01T10:00:00.000Z");
        const status = (itemId: VibeItemId) => Effect.map(getItem(itemId), (item) => item.status);
        yield* scheduler.drain;
        yield* scheduler.drain;
        assert.strictEqual(yield* status(older), "working");
        assert.strictEqual(yield* status(newer), "queued");
        assert.strictEqual(yield* status(VibeItemId.make("holder-0")), "queued");
        // It says why, and pauses neither the other blocker nor a release.
        assert.strictEqual((yield* boards.snapshot(projectId)).blockerWait?.cause.kind, "slot");
        assert.lengthOf(
          world.commands.filter((command) => command.type === "thread.turn.interrupt"),
          1,
        );
      }),
    ),
  );

  it.effect(
    "a runnable board blocker preempts across boards when global slots are full, beats priority-allocated tickets, and spares held or folder boards",
    () =>
      withProjects(
        ["busy", "filler", "held", "plain", "rival"],
        (world, [busy, filler, held, plain, rival]) =>
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;
            const store = yield* VibeStore;
            // Put "plain" on a detached HEAD so Vibe runs it in folder mode without auto-bootstrapping Git.
            assert.strictEqual(runGit(plain!.folder, ["checkout", "--detach", "HEAD"]).exitCode, 0);
            yield* boards.updateBoard({ projectId: busy!.id, maxConcurrentAgents: 32 });
            yield* boards.updateBoard({ projectId: filler!.id, maxConcurrentAgents: 32 });
            yield* boards.updateBoard({ projectId: held!.id, maxConcurrentAgents: 2 });
            yield* boards.updateBoard({ projectId: plain!.id, maxConcurrentAgents: 1 });
            yield* boards.updateBoard({ projectId: rival!.id, maxConcurrentAgents: 1 });

            // Start 1 folder-mode active item on `plain`.
            const plainItem = yield* boards.createItem({
              projectId: plain!.id,
              title: "Folder work",
              description: "",
            });
            // Start 1 ordinary active item on `held`, plus a queued hold on `held` (held by a
            // non-runnable capacityHold so `held` has its own active gate.blockerId !== null).
            const heldWork = yield* boards.createItem({
              projectId: held!.id,
              title: "Held board work",
              description: "",
            });
            const seed = yield* boards.createItem({
              projectId: busy!.id,
              title: "Seed",
              description: "",
            });
            yield* scheduler.drain;
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(plainItem.itemId)).workspaceKind, "folder");
            const template = yield* getItem(seed.itemId);
            // Keep `seed` as the sole ordinary low-priority item on `busy` (with a real live
            // worktree on disk), and fill the remaining global slots across `busy` (31 + seed = 32)
            // and `filler` (rest) with priority-allocated blockers so an equal priority-allocated
            // rival cannot preempt them.
            const seedStartedAt = "2026-06-01T10:59:00.000Z" as VibeItemRecord["startedAt"];
            yield* store.saveItem({
              ...template,
              priority: "low",
              startedAt: seedStartedAt,
            });

            const heldBlocker = yield* boards.createItem({
              projectId: held!.id,
              title: "Held board blocker",
              description: "",
            });
            yield* store.saveItem({
              ...(yield* getItem(heldBlocker.itemId)),
              mergePriority: true,
              deployRecovery: {
                releaseId: VibeReleaseId.make("held-cap"),
                targetBranch: "main",
                deployThreadId: null,
                failedAt: template.createdAt,
                manual: true,
                capacityHold: true,
              },
            });

            const busySynthetic = 31;
            const fillerSynthetic = VIBE_MAX_CONCURRENT_AGENTS_GLOBAL - 3 - busySynthetic;
            const addSynthetic = (targetProject: ProjectId, prefix: string, count: number) =>
              Effect.gen(function* () {
                for (let index = 0; index < count; index += 1) {
                  const id = VibeItemId.make(`${prefix}-${index}`);
                  yield* store.insertItem({
                    ...template,
                    itemId: id,
                    projectId: targetProject,
                    title: `${prefix} ${index}`,
                    position: index + 2,
                    workerThreadId: ThreadId.make(`${VIBE_WORKER_THREAD_ID_PREFIX}${id}`),
                    promptMessageId: MessageId.make(`prompt-${id}`),
                    priority: "blocker",
                    priorityResourceAllocation: true,
                    startedAt:
                      `2026-06-01T10:00:${String(index).padStart(2, "0")}.000Z` as VibeItemRecord["startedAt"],
                  });
                }
              });
            yield* addSynthetic(busy!.id, "busy", busySynthetic);
            yield* addSynthetic(filler!.id, "filler", fillerSynthetic);
            const chat = world.shells.get(template.workerThreadId!)!;
            for (const targetProject of [busy!.id, filler!.id]) {
              for (const { workerThreadId } of yield* store.listProjectItemsByStatus(
                targetProject,
                ["working"],
              ))
                world.shells.set(workerThreadId!, { ...chat, id: workerThreadId! });
            }
            yield* boards.updateBoard({ projectId: busy!.id, autoDequeue: false });

            // Queue both an Auto-dequeue priority-allocated blocker-priority ticket on `rival`
            // and a runnable deploy-recovery blocker on `projectId`.
            const rivalAllocated = yield* boards.createItem({
              projectId: rival!.id,
              title: "Allocated rival",
              description: "",
              priorityResourceAllocation: true,
              priority: "blocker",
            });
            const blocker = yield* boards.createItem({
              projectId,
              title: "Resolve failed deploy for v10.0.0",
              description: "",
            });
            yield* store.saveItem({
              ...(yield* getItem(blocker.itemId)),
              priority: "blocker",
              mergePriority: true,
              deployRecovery: {
                releaseId: VibeReleaseId.make("global-recovery"),
                targetBranch: "main",
                deployThreadId: null,
                failedAt: template.createdAt,
                manual: false,
              },
            });

            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(blocker.itemId)).status, "working");
            // The board blocker ran before allocatedBoards and won the sole ordinary slot,
            // so the rival priority-allocated ticket had no lower-ranked holder left to pause.
            assert.strictEqual((yield* getItem(rivalAllocated.itemId)).status, "queued");
            // Neither the folder-mode board nor the board with its own hold was touched.
            assert.strictEqual((yield* getItem(plainItem.itemId)).status, "working");
            assert.strictEqual((yield* getItem(heldWork.itemId)).status, "working");
            // The ordinary low-priority item (`seed`) on `busy` was displaced and stamped with preemptedAt.
            const displaced = yield* store.listProjectItemsByStatus(busy!.id, ["queued"]);
            assert.lengthOf(displaced, 1);
            assert.strictEqual(displaced[0]!.itemId, seed.itemId);
            assert.ok(displaced[0]!.preemptedAt);

            // Pause rival so we verify the displaced item on Manual board `busy` auto-resumes
            // once the blocker finishes and frees the global slot.
            yield* boards.updateBoard({ projectId: rival!.id, status: "paused" });
            yield* store.saveItem({
              ...(yield* getItem(blocker.itemId)),
              status: "done",
              mergePriority: false,
            });
            yield* scheduler.drain;
            assert.strictEqual((yield* getItem(displaced[0]!.itemId)).status, "working");
            assert.isUndefined((yield* getItem(displaced[0]!.itemId)).preemptedAt);
          }),
      ),
  );

  it.effect("never preempts active work on a folder-mode board for a queued blocker", () =>
    withProjects(["plain"], (_world, [plain]) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        assert.strictEqual(runGit(plain!.folder, ["checkout", "--detach", "HEAD"]).exitCode, 0);
        const active = yield* boards.createItem({
          projectId: plain!.id,
          title: "Active folder task",
          description: "",
        });
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(active.itemId)).status, "working");
        assert.strictEqual((yield* getItem(active.itemId)).workspaceKind, "folder");

        const blocker = yield* boards.createItem({
          projectId: plain!.id,
          title: "Folder blocker",
          description: "",
        });
        yield* store.saveItem({
          ...(yield* getItem(blocker.itemId)),
          priority: "blocker",
          mergePriority: true,
          deployRecovery: {
            releaseId: VibeReleaseId.make("folder-recovery"),
            targetBranch: "main",
            deployThreadId: null,
            failedAt: active.createdAt,
            manual: false,
          },
        });
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(active.itemId)).status, "working");
        assert.strictEqual((yield* getItem(blocker.itemId)).status, "queued");
      }),
    ),
  );

  it.effect("resolves a project's folder once per pass, however many items it has", () =>
    withProjects([], (world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({ projectId, maxConcurrentAgents: 2 });
        for (const title of ["First", "Second"])
          yield* boards.createItem({ projectId, title, description: "" });
        yield* scheduler.drain;
        const active = (yield* store.listItems(projectId)).filter(
          (item) => item.status === "working",
        );
        assert.lengthOf(active, 2);
        // The worktrees made in that pass are already used by it.
        for (const { worktreePath } of active) assert.isTrue(NodeFS.existsSync(worktreePath!));
        yield* scheduler.drain;

        const seen = countLookups(world);
        const lookups = Effect.sync(
          () => seen.folders.filter((path) => path === world.workspaceRoot).length,
        );
        yield* Effect.gen(function* () {
          yield* scheduler.drain;
          assert.strictEqual(yield* lookups, 1);
          // Nothing is carried over: the next pass looks again, with no time in between.
          yield* seen.reset;
          yield* scheduler.drain;
          assert.strictEqual(yield* lookups, 1);
        }).pipe(Effect.ensuring(seen.restore));
      }),
    ),
  );

  it.effect("uses a changed repository path at once, within the same pass", () =>
    withProjects(["library"], (world, [library]) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const resolved = new Map();
        const root = Effect.map(boards.projectContext(projectId, { resolved }), (context) => {
          const { workspaceRoot, deployWorkspaceRoot } = Option.getOrThrow(context);
          return [workspaceRoot, deployWorkspaceRoot];
        });
        yield* boards.ensureBoard(projectId);
        assert.deepStrictEqual(yield* root, [world.workspaceRoot, world.workspaceRoot]);
        yield* boards.updateBoard({ projectId, gitRepoPath: library!.folder });
        assert.deepStrictEqual(yield* root, [library!.folder, library!.folder]);
        // A moved project is a new path too, and a removed one is gone.
        yield* boards.updateBoard({ projectId, gitRepoPath: null });
        const moved = `${world.workspaceRoot}-moved`;
        NodeFS.renameSync(world.workspaceRoot, moved);
        world.workspaceRoot = moved;
        assert.deepStrictEqual(yield* root, [moved, moved]);
        world.hideProject = true;
        assert.isTrue(Option.isNone(yield* boards.projectContext(projectId, { resolved })));
      }),
    ),
  );

  it.effect("starts nothing for a removed project, and starts it when the project is back", () =>
    withProjects([], (world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const { itemId } = yield* boards.createItem({
          projectId,
          title: "Queued",
          description: "",
        });
        world.hideProject = true;
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(itemId)).status, "queued");
        world.hideProject = false;
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(itemId)).status, "working");
      }),
    ),
  );

  it.effect("counts an item that took a slot after the boards were looked up", () =>
    withProjects(["late"], (world, [late]) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        yield* boards.ensureBoard(late!.id);
        const { itemId } = yield* boards.createItem({ projectId, title: "Next", description: "" });
        const template = yield* getItem(itemId);
        yield* pastDetectionCache;
        const store = yield* VibeStore;
        // The other board has no work when the pass looks, then fills every slot.
        let filled = false;
        world.onGitExecute = () =>
          Effect.suspend(() => {
            if (filled) return Effect.void;
            filled = true;
            return fillEverySlot(template, late!.id).pipe(
              Effect.provideService(VibeStore, store),
              Effect.orDie,
            );
          });
        yield* scheduler.drain;
        world.onGitExecute = undefined;
        assert.isTrue(filled);
        assert.strictEqual((yield* getItem(itemId)).status, "queued");
      }),
    ),
  );

  it.effect("does not count the items of a removed project", () =>
    withProjects(["removed"], (world, [removed]) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        yield* boards.ensureBoard(removed!.id);
        const { itemId } = yield* boards.createItem({ projectId, title: "Next", description: "" });
        yield* fillEverySlot(yield* getItem(itemId), removed!.id);
        world.otherProjects!.delete(removed!.id);
        yield* scheduler.drain;
        assert.strictEqual((yield* getItem(itemId)).status, "working");
      }),
    ),
  );

  for (const wait of ["device resource", "merge"] as const) {
    it.effect(`resumes a board whose only item waited for a ${wait}`, () =>
      withProjects([], (world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const item = yield* startItem(world);
          const threadId = item.workerThreadId!;
          yield* settleTurn(world, {
            threadId,
            messageId: item.promptMessageId!,
            state: "completed",
          });
          if (wait === "merge") {
            yield* store.saveItem({ ...item, status: "waiting-merge" });
            yield* store.upsertMergeWait({
              projectId,
              itemId: item.itemId,
              targetItemId: VibeItemId.make("merged-item"),
              targetItemTitle: "Merged first",
              reason: null,
              requestedAt: item.updatedAt,
            });
            yield* boards.clearMergeWait(item.itemId);
          } else {
            yield* store.saveItem({ ...item, status: "waiting-resource" });
            yield* store.insertResourceLease({
              leaseId: VibeResourceLeaseId.make("granted-lease"),
              resourceKey: "test bench",
              resourceName: VibeHostResourceName.make("Test bench"),
              projectId,
              itemId: item.itemId,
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
          }
          assert.deepStrictEqual(
            (yield* store.listItems(projectId)).map(({ status }) => status),
            [wait === "merge" ? "waiting-merge" : "waiting-resource"],
          );
          yield* scheduler.drain;
          assert.strictEqual((yield* getItem(item.itemId)).status, "working");
        }),
      ),
    );
  }
});
