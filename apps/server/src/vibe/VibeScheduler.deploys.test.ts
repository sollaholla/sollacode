// @effect-diagnostics nodeBuiltinImport:off - The worktree test builds a throwaway git repository in a temp directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  CommandId,
  EnvironmentId,
  isVibeDeployThreadId,
  ProjectId,
  VibeReleaseId,
  ThreadId,
  VIBE_REVIEW_THREAD_ID_PREFIX,
  VIBE_WORKER_THREAD_ID_PREFIX,
  VibeItemId,
  type OrchestrationCommand,
  type VibeDeployDrain,
  type VibeRestartImpactEntry,
} from "@t3tools/contracts";
import { VibeConnectedComputers } from "./connectedDeploys.ts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { ServerConfig } from "../config.ts";
import { refreshProjectionThreadBackgroundTasks } from "../persistence/BackgroundTaskProjection.ts";
import {
  VibeStore,
  type VibeItemRecord,
  type VibeReleaseRecord,
} from "../persistence/Services/VibeStore.ts";
import type { VibeLandedChanges } from "./vibeReleaseVersion.ts";
import { makeInitialReleaseRecord, VibeBoards } from "./VibeBoards.ts";
import { VIBE_NO_SUBMIT_GRACE_MS, VibeScheduler, make as makeScheduler } from "./VibeScheduler.ts";
import {
  type World,
  decodeBoardUpdate,
  deployRecoveryFixture,
  encodeUnknownJson,
  getItem,
  lastTurnStart,
  makeLayer,
  makeShell,
  model,
  newWorld,
  projectId,
  runGit,
  setUp,
  settleTurn,
  startItem,
  turnStarts,
} from "./VibeScheduler.test-fixture.ts";

describe("VibeScheduler release versions at landing", () => {
  const stageRelease = Effect.fn("stageLandingRelease")(function* (
    world: World,
    title: string,
    releaseVersion: VibeReleaseRecord["releaseVersion"] = null,
  ) {
    const boards = yield* VibeBoards;
    const board = yield* boards.ensureBoard(projectId);
    const context = Option.getOrThrow(
      yield* boards.projectContext(projectId, { gitRepoPath: null, deployWorkspacePath: null }),
    );
    const { itemId } = yield* boards.createItem({ projectId, title, description: "" });
    const now = DateTime.formatIso(yield* DateTime.now);
    const releaseId = VibeReleaseId.make(`landing-${title}`);
    const prepared = yield* boards.prepareRelease(
      makeInitialReleaseRecord({
        releaseId,
        projectId,
        workspaceRoot: world.workspaceRoot,
        baseBranch: "main",
        releaseVersion,
        status: "shipping",
        autoApproved: true,
        itemIds: [itemId],
        itemTitles: [title],
        landedCommits: [],
        createdAt: now,
        shippedAt: null,
      }),
      context,
      board,
    );
    yield* boards.store.withTransaction(boards.recordRelease(prepared));
    return { itemId, releaseId };
  });
  /** Records a landing the way the merge step does: under the board lock, in one transaction. */
  const land = Effect.fn("landStagedRelease")(function* (
    staged: { readonly itemId: VibeItemId },
    commit: string,
    changes: VibeLandedChanges,
  ) {
    const boards = yield* VibeBoards;
    const item = yield* getItem(staged.itemId);
    const now = DateTime.formatIso(yield* DateTime.now);
    return yield* boards.withLock(
      boards.store.withTransaction(
        boards.recordReleaseMember(
          item,
          { itemId: staged.itemId, status: "landed", commit },
          now,
          undefined,
          changes,
        ),
      ),
    );
  });
  const releaseOf = (releaseId: VibeReleaseId) =>
    Effect.gen(function* () {
      const store = yield* VibeStore;
      return Option.getOrThrow(yield* store.getRelease(releaseId));
    });

  it.effect("a build-affecting landing takes the next patch after the newest version", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        yield* land(yield* stageRelease(world, "prior", "v0.1.1100"), "1".repeat(40), "build");

        const build = yield* stageRelease(world, "build");
        const landed = yield* land(build, "2".repeat(40), "build");
        assert.strictEqual(landed.releaseVersion, "v0.1.1101");
        assert.isNull(landed.releaseVersionSkip);
        const release = yield* releaseOf(build.releaseId);
        assert.strictEqual(release.status, "shipped");
        assert.strictEqual(release.releaseVersion, "v0.1.1101");
        assert.isNull(release.releaseVersionSkip ?? null);
        assert.strictEqual((yield* getItem(build.itemId)).releaseVersion, "v0.1.1101");

        // Unreadable changes are versioned too, never silently skipped.
        const unknown = yield* stageRelease(world, "unknown");
        yield* land(unknown, "3".repeat(40), "unknown");
        assert.strictEqual((yield* releaseOf(unknown.releaseId)).releaseVersion, "v0.1.1102");

        const history = (yield* boards.releaseHistory({ projectId })).releases;
        const entry = history.find((candidate) => candidate.releaseId === build.releaseId);
        assert.strictEqual(entry?.releaseVersion, "v0.1.1101");
        assert.isUndefined(entry?.releaseVersionSkip);
      }),
    ),
  );

  it.effect("a docs-only landing gets no version and records why", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        yield* land(yield* stageRelease(world, "prior", "v0.1.1100"), "1".repeat(40), "build");

        const docs = yield* stageRelease(world, "docs");
        const landed = yield* land(docs, "2".repeat(40), "non-build");
        assert.isNull(landed.releaseVersion);
        assert.strictEqual(landed.releaseVersionSkip, "no-build-changes");
        const release = yield* releaseOf(docs.releaseId);
        assert.strictEqual(release.status, "shipped");
        assert.isNull(release.releaseVersion);
        assert.strictEqual(release.releaseVersionSkip, "no-build-changes");
        assert.isNull((yield* getItem(docs.itemId)).releaseVersion);

        const history = (yield* boards.releaseHistory({ projectId })).releases;
        const entry = history.find((candidate) => candidate.releaseId === docs.releaseId);
        assert.isNull(entry?.releaseVersion);
        assert.strictEqual(entry?.releaseVersionSkip, "no-build-changes");

        // The skipped release does not use up a version: the next build change takes v0.1.1101.
        const build = yield* stageRelease(world, "build");
        yield* land(build, "3".repeat(40), "build");
        assert.strictEqual((yield* releaseOf(build.releaseId)).releaseVersion, "v0.1.1101");
      }),
    ),
  );

  it.effect("counts versions that landed without a release, on the same branch only", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const store = yield* VibeStore;
        /** An item saved under `version` without a release, merged into `baseBranch` if set. */
        const saveItem = Effect.fn("test.saveVersionedItem")(function* (
          version: string,
          baseBranch: string | null,
        ) {
          const { itemId } = yield* boards.createItem({
            projectId,
            title: version,
            description: "",
          });
          yield* store.saveItem({
            ...(yield* getItem(itemId)),
            repositoryRoot: world.workspaceRoot,
            baseBranch: baseBranch as VibeItemRecord["baseBranch"],
            mergedCommit: (baseBranch === null
              ? null
              : "a".repeat(40)) as VibeItemRecord["mergedCommit"],
            releaseVersion: version as VibeItemRecord["releaseVersion"],
          });
          return { itemId };
        });
        yield* land(yield* stageRelease(world, "prior", "v0.1.1100"), "1".repeat(40), "build");
        yield* saveItem("v0.1.1101", "main");
        yield* saveItem("v0.1.2000", "dev");
        yield* saveItem("v0.1.3000", null);
        const build = yield* stageRelease(world, "build");
        yield* land(build, "2".repeat(40), "build");
        assert.strictEqual((yield* releaseOf(build.releaseId)).releaseVersion, "v0.1.1102");

        // An item's own landed row is not another landing: its free version stays.
        const free = yield* saveItem("v0.1.1103", "main");
        assert.strictEqual(
          (yield* land(free, "a".repeat(40), "build")).releaseVersion,
          "v0.1.1103",
        );
        // A used one moves on, and the item says so.
        const used = yield* saveItem("v0.1.1102", "main");
        assert.strictEqual(
          (yield* land(used, "a".repeat(40), "build")).releaseVersion,
          "v0.1.1104",
        );
        assert.strictEqual((yield* getItem(used.itemId)).releaseVersion, "v0.1.1104");
      }),
    ),
  );

  it.effect("a batch an item has left no longer fixes its version", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const store = yield* VibeStore;
        const { itemId, releaseId } = yield* stageRelease(world, "left", "v0.1.1200");
        const mate = yield* boards.createItem({ projectId, title: "mate", description: "" });
        const batch = yield* releaseOf(releaseId);
        yield* store.saveRelease({ ...batch, itemIds: [itemId, mate.itemId] });
        const context = Option.getOrThrow(
          yield* boards.projectContext(projectId, { gitRepoPath: null, deployWorkspacePath: null }),
        );
        const versions = Effect.flatMap(getItem(itemId), (item) =>
          boards.releaseVersionContext({
            projectId,
            item,
            workspaceRoot: world.workspaceRoot,
            targetBranch: "main",
            context,
          }),
        );
        assert.strictEqual((yield* versions).requestedVersion, "v0.1.1200");

        const now = DateTime.formatIso(yield* DateTime.now);
        yield* boards.recordReleaseMember(
          yield* getItem(itemId),
          { itemId, status: "cancelled" },
          now,
        );
        assert.strictEqual((yield* releaseOf(releaseId)).status, "shipping");
        assert.deepStrictEqual(yield* versions, {
          requestedVersion: null,
          latestShippedVersion: "v0.1.1200",
          suggestedNextVersion: "v0.1.1201",
        });
      }),
    ),
  );

  it.effect("two releases landing at the same time get distinct versions", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        yield* land(yield* stageRelease(world, "prior", "v0.1.1100"), "1".repeat(40), "build");
        const first = yield* stageRelease(world, "first");
        const second = yield* stageRelease(world, "second");

        const results = yield* Effect.all(
          [land(first, "2".repeat(40), "build"), land(second, "3".repeat(40), "build")],
          { concurrency: "unbounded" },
        );
        const versions = [
          (yield* releaseOf(first.releaseId)).releaseVersion,
          (yield* releaseOf(second.releaseId)).releaseVersion,
        ];
        assert.deepStrictEqual(
          versions.toSorted(),
          ["v0.1.1101", "v0.1.1102"],
          "each concurrent landing reads the version the other one recorded",
        );
        assert.deepStrictEqual(
          results.map((result) => result.releaseVersion),
          versions,
        );
      }),
    ),
  );
});

describe("VibeScheduler pre-install drain", () => {
  const elsewhere = ProjectId.make("project-elsewhere");
  const MINUTE = 60_000;

  /**
   * A Builder chat in another project on this host with a background task
   * running, as a provider reports it. The scheduler never steps that item:
   * its project has no folder here, like a board run by another project.
   */
  const startBackgroundTask = Effect.fn("startBackgroundTaskFixture")(function* (
    world: World,
    label: string,
  ) {
    const sql = yield* SqlClient.SqlClient;
    yield* (yield* VibeBoards).ensureBoard(elsewhere);
    const now = DateTime.formatIso(yield* DateTime.now);
    const itemId = VibeItemId.make("elsewhere-build");
    const threadId = ThreadId.make(`${VIBE_WORKER_THREAD_ID_PREFIX}${itemId}:a`);
    yield* sql`
      INSERT INTO vibe_items (item_id, project_id, title, description, status, position,
        review_round_limit, worker_thread_id, created_at, updated_at)
      VALUES (${itemId}, ${elsewhere}, 'Release-blocking build', '', 'working', 1, 6,
        ${threadId}, ${now}, ${now})
    `;
    const create = {
      type: "thread.create",
      commandId: CommandId.make(`fixture:${threadId}`),
      threadId,
      projectId: elsewhere,
      title: "Release-blocking build",
      modelSelection: model,
      runtimeMode: "full-access",
      interactionMode: "agent",
      branch: null,
      worktreePath: null,
      createdAt: now,
    } satisfies Extract<OrchestrationCommand, { type: "thread.create" }>;
    world.shells.set(threadId, makeShell(create));
    yield* sql`
      INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at,
        runtime_mode, interaction_mode, is_side_chat)
      VALUES (${threadId}, ${elsewhere}, 'Release-blocking build', ${now}, ${now},
        'full-access', 'agent', 0)
    `;
    const report = (kind: "task.started" | "task.completed", at: string) =>
      Effect.gen(function* () {
        yield* sql`
          INSERT INTO projection_thread_activities
            (activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at)
          VALUES (${`${kind}:${threadId}`}, ${threadId}, 'turn-1', 'info', ${kind}, ${kind},
            ${yield* encodeUnknownJson({ taskId: "task-1", taskType: "local_bash", detail: label })}, NULL, ${at})
        `;
        yield* refreshProjectionThreadBackgroundTasks(sql, threadId);
      });
    yield* report("task.started", now);
    return {
      itemId,
      threadId,
      finish: DateTime.now.pipe(
        Effect.flatMap((now) => report("task.completed", DateTime.formatIso(now))),
      ),
    };
  });

  const queueDeploy = Effect.fn("queueDrainDeployFixture")(function* (
    version: string,
    landedCommits: ReadonlyArray<string> = [],
  ) {
    const boards = yield* VibeBoards;
    const store = yield* VibeStore;
    const releaseId = VibeReleaseId.make(`drain-${version}`);
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* store.insertRelease(
      makeInitialReleaseRecord({
        releaseId,
        projectId,
        baseBranch: "main",
        releaseVersion: version as NonNullable<
          ReturnType<typeof makeInitialReleaseRecord>["releaseVersion"]
        >,
        status: "shipped",
        autoApproved: false,
        itemIds: [],
        itemTitles: [],
        landedCommits,
        createdAt: now,
        shippedAt: now,
      }),
    );
    yield* boards.deployRelease({ releaseId });
    return releaseId;
  });

  const deployThreads = (world: World) =>
    world.commands.filter(
      (command) => command.type === "thread.create" && isVibeDeployThreadId(command.threadId),
    );
  const lastTurnStartTo = (world: World, threadId: ThreadId) => {
    const last = turnStarts(world).findLast((command) => command.threadId === threadId);
    assert.ok(last, "a turn was sent to the chat");
    return last;
  };
  const notices = (world: World, threadId: ThreadId) =>
    turnStarts(world).filter(
      (command) =>
        command.threadId === threadId &&
        command.message.text.includes("Vibe is holding that deploy"),
    );

  it.effect("off by default: installs in the same pass and names the running task", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        assert.strictEqual((yield* boards.snapshot(projectId)).board.preInstallDrainMinutes, 0);
        const task = yield* startBackgroundTask(world, "Unity release build");
        const releaseId = yield* queueDeploy("v1.0.0");
        yield* scheduler.drain;
        assert.lengthOf(deployThreads(world), 1);
        const release = Option.getOrThrow(yield* store.getRelease(releaseId));
        assert.strictEqual(release.deployStatus, "running");
        assert.strictEqual(release.deployDrain?.state, "off");
        assert.deepStrictEqual(
          release.deployDrain?.entries.map((entry) => [entry.kind, entry.label, entry.itemId]),
          [["background-task", "Unity release build", task.itemId]],
        );
        assert.include(lastTurnStart(world).message.text, "Unity release build");
        assert.include(lastTurnStart(world).message.text, "Pre-install drain: off");
        assert.notInclude(lastTurnStart(world).message.text, "Solla restart");
        assert.lengthOf(notices(world, task.threadId), 0);
        const entry = (yield* boards.releaseHistory({ projectId })).releases.find(
          (candidate) => candidate.releaseId === releaseId,
        );
        assert.strictEqual(entry?.deployDrain?.entries[0]?.label, "Unity release build");
        assert.isTrue(Option.isNone(yield* store.getDeployDrain(projectId)));
      }),
    ),
  );

  it.effect("waits for a running task, tells its chat once, then installs when it ends", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard(
          yield* decodeBoardUpdate({ projectId, preInstallDrainMinutes: 30 }),
        );
        const task = yield* startBackgroundTask(world, "Unity release build");
        const releaseId = yield* queueDeploy("v1.0.0");
        yield* scheduler.drain;
        assert.lengthOf(deployThreads(world), 0);
        assert.lengthOf(notices(world, task.threadId), 1);
        assert.include(notices(world, task.threadId)[0]!.message.text, "Unity release build");
        assert.notInclude(notices(world, task.threadId)[0]!.message.text, "Solla will restart");
        const waiting = (yield* boards.releaseHistory({ projectId })).releases.find(
          (entry) => entry.releaseId === releaseId,
        );
        assert.strictEqual(waiting?.deployDrain?.state, "waiting");
        assert.strictEqual(
          Date.parse(waiting!.deployDrain!.until!) - Date.parse(waiting!.deployDrain!.startedAt),
          30 * MINUTE,
        );
        yield* TestClock.adjust(5 * MINUTE);
        yield* scheduler.drain;
        assert.lengthOf(deployThreads(world), 0);
        assert.lengthOf(notices(world, task.threadId), 1, "a chat is told once per drain");
        yield* task.finish;
        yield* scheduler.drain;
        assert.lengthOf(deployThreads(world), 1);
        const release = Option.getOrThrow(yield* store.getRelease(releaseId));
        assert.strictEqual(release.deployDrain?.state, "cleared");
        assert.deepStrictEqual(release.deployDrain?.entries, []);
        assert.deepStrictEqual(release.deployDrain?.notifiedThreadIds, [task.threadId]);
        assert.isTrue(Option.isNone(yield* store.getDeployDrain(projectId)));
      }),
    ),
  );

  /**
   * A daemon left running in the job of a review round that has passed, on
   * another project's item. Its chat is live, so a notice would reach it.
   */
  const startLeftoverDaemon = Effect.fn("startLeftoverDaemonFixture")(function* (world: World) {
    const sql = yield* SqlClient.SqlClient;
    const now = DateTime.formatIso(yield* DateTime.now);
    const itemId = VibeItemId.make("elsewhere-review");
    const reviewerThreadId = ThreadId.make(`${VIBE_REVIEW_THREAD_ID_PREFIX}${itemId}:r1`);
    yield* sql`
      INSERT INTO vibe_items (item_id, project_id, title, description, status, position,
        review_round_limit, worker_thread_id, active_review_id, created_at, updated_at)
      VALUES (${itemId}, ${elsewhere}, 'Graded checklist', '', 'reviewing', 2, 6,
        ${`${VIBE_WORKER_THREAD_ID_PREFIX}${itemId}:a`}, 'elsewhere-r1', ${now}, ${now})
    `;
    yield* sql`
      INSERT INTO vibe_reviews (review_id, item_id, round, reviewer_thread_id, status,
        target_grade, grades_json, prompt_message_id, created_at)
      VALUES ('elsewhere-r1', ${itemId}, 1, ${reviewerThreadId}, 'passed', 'A', '[]',
        'prompt-elsewhere-r1', ${now})
    `;
    yield* sql`
      INSERT INTO vibe_process_sessions (token, epoch, thread_id, item_id, worktree, started, snapshot)
      VALUES (${"f".repeat(32)}, 'e', ${reviewerThreadId}, ${itemId}, '/w', 1,
        '[{"pid":4242,"started":"1","executable":"/usr/bin/gradle","group":4242,"detached":true}]')
    `;
    world.shells.set(
      reviewerThreadId,
      makeShell({
        type: "thread.create",
        commandId: CommandId.make(`fixture:${reviewerThreadId}`),
        threadId: reviewerThreadId,
        projectId: elsewhere,
        title: "Graded checklist review",
        modelSelection: model,
        runtimeMode: "full-access",
        interactionMode: "agent",
        branch: null,
        worktreePath: null,
        createdAt: now,
      }),
    );
    yield* sql`
      INSERT INTO projection_threads (thread_id, project_id, title, created_at, updated_at,
        runtime_mode, interaction_mode, is_side_chat)
      VALUES (${reviewerThreadId}, ${elsewhere}, 'Graded checklist review', ${now}, ${now},
        'full-access', 'agent', 0)
    `;
    return {
      itemId,
      threadId: reviewerThreadId,
      turns: () => turnStarts(world).filter((command) => command.threadId === reviewerThreadId),
    };
  });

  it.effect(
    "lists a leftover daemon from a finished review without holding the deploy or telling its chat",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          yield* boards.updateBoard(
            yield* decodeBoardUpdate({ projectId, preInstallDrainMinutes: 30 }),
          );
          const task = yield* startBackgroundTask(world, "Unity release build");
          const leftover = yield* startLeftoverDaemon(world);
          const releaseId = yield* queueDeploy("v1.0.0");

          yield* scheduler.drain;
          assert.lengthOf(deployThreads(world), 0, "the running task holds the deploy");
          assert.lengthOf(notices(world, task.threadId), 1);
          assert.lengthOf(leftover.turns(), 0, "a leftover's chat is never told");
          const waiting = Option.getOrThrow(yield* store.getRelease(releaseId)).deployDrain;
          assert.strictEqual(waiting?.state, "waiting");
          assert.deepStrictEqual(waiting?.notifiedThreadIds, [task.threadId]);
          assert.deepStrictEqual(
            waiting?.entries.map((entry) => [entry.threadId, entry.leftover ?? false]),
            [
              [task.threadId, false],
              [leftover.threadId, true],
            ],
          );

          // Only the leftover remains: it is recorded but does not hold the deploy.
          yield* task.finish;
          yield* scheduler.drain;
          assert.lengthOf(deployThreads(world), 1);
          const release = Option.getOrThrow(yield* store.getRelease(releaseId));
          assert.strictEqual(release.deployDrain?.state, "cleared");
          assert.deepStrictEqual(
            release.deployDrain?.entries.map((entry) => [entry.label, entry.leftover]),
            [["gradle (4242)", true]],
          );
          const shown = (yield* boards.releaseHistory({ projectId })).releases.find(
            (entry) => entry.releaseId === releaseId,
          );
          assert.strictEqual(shown?.deployDrain?.entries[0]?.leftover, true);
          const prompt = lastTurnStartTo(world, release.deployThreadId!).message.text;
          assert.include(prompt, "possibly orphaned detached process gradle (4242)");
          assert.include(prompt, "no running Vibe work left to wait for");
          assert.lengthOf(leftover.turns(), 0);
          assert.isTrue(Option.isNone(yield* store.getDeployDrain(projectId)));
        }),
      ),
  );

  it.effect("notes and tells only the running work when the wait runs out", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({ projectId, preInstallDrainMinutes: 20 });
        const task = yield* startBackgroundTask(world, "Unity release build");
        const leftover = yield* startLeftoverDaemon(world);
        const releaseId = yield* queueDeploy("v1.0.0");
        yield* scheduler.drain;
        yield* TestClock.adjust(20 * MINUTE);
        yield* scheduler.drain;
        assert.lengthOf(deployThreads(world), 1);
        const release = Option.getOrThrow(yield* store.getRelease(releaseId));
        assert.strictEqual(release.deployDrain?.state, "bound");
        assert.deepStrictEqual(
          release.deployDrain?.entries.map((entry) => [entry.threadId, entry.leftover ?? false]),
          [
            [task.threadId, false],
            [leftover.threadId, true],
          ],
        );
        assert.isTrue(
          (yield* store.listItemNotes(task.itemId, 20)).some((entry) =>
            entry.text.includes("20-minute pre-install drain ran out"),
          ),
        );
        assert.isFalse(
          (yield* store.listItemNotes(leftover.itemId, 20)).some((entry) =>
            entry.text.includes("pre-install drain"),
          ),
          "a leftover's item gets no note",
        );
        assert.lengthOf(leftover.turns(), 0, "a leftover's chat is never told");
        // The deploy prompt still names the leftover, marked as such.
        assert.include(
          lastTurnStartTo(world, release.deployThreadId!).message.text,
          "possibly orphaned detached process gradle (4242)",
        );
      }),
    ),
  );

  it.effect("installs at the bound across a restart, records the task and notes its item", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({ projectId, preInstallDrainMinutes: 20 });
        const task = yield* startBackgroundTask(world, "Unity release build");
        const releaseId = yield* queueDeploy("v1.0.0");
        yield* scheduler.drain;
        yield* TestClock.adjust(10 * MINUTE);
        // A restarted server keeps the original start, so the bound does not grow.
        const restarted = yield* makeScheduler;
        yield* restarted.drain;
        assert.lengthOf(deployThreads(world), 0);
        assert.lengthOf(notices(world, task.threadId), 1);
        yield* TestClock.adjust(10 * MINUTE - 1);
        yield* restarted.drain;
        assert.lengthOf(deployThreads(world), 0);
        yield* TestClock.adjust(1);
        yield* restarted.drain;
        assert.lengthOf(deployThreads(world), 1);
        const release = Option.getOrThrow(yield* store.getRelease(releaseId));
        assert.strictEqual(release.deployDrain?.state, "bound");
        assert.strictEqual(release.deployDrain?.entries[0]?.label, "Unity release build");
        assert.include(lastTurnStart(world).message.text, "the bound ran out");
        const notes = yield* store.listItemNotes(task.itemId, 20);
        assert.isTrue(
          notes.some(
            (entry) =>
              entry.text.includes("20-minute pre-install drain ran out") &&
              entry.text.includes("Unity release build") &&
              !entry.text.includes("restarts Solla"),
          ),
        );
        assert.isTrue(
          turnStarts(world).some(
            (command) =>
              command.threadId === task.threadId &&
              command.message.text.includes("is starting now because the pre-install wait") &&
              !command.message.text.includes("Solla is restarting"),
          ),
        );
      }),
    ),
  );

  it.effect("folds three deploys queued during a drain into one newest install", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({
          projectId,
          deployQueuePolicy: "newest",
          preInstallDrainMinutes: 30,
        });
        const task = yield* startBackgroundTask(world, "Unity release build");
        const sha = runGit(world.workspaceRoot, ["rev-parse", "main"]).stdout.trim();
        const first = yield* queueDeploy("v1.0.0", [sha]);
        yield* scheduler.drain;
        yield* TestClock.adjust(10 * MINUTE);
        const second = yield* queueDeploy("v1.0.1", [sha]);
        yield* scheduler.drain;
        yield* TestClock.adjust(10 * MINUTE);
        const third = yield* queueDeploy("v1.0.2", [sha]);
        yield* scheduler.drain;
        assert.lengthOf(deployThreads(world), 0);
        const history = (yield* boards.releaseHistory({ projectId })).releases;
        assert.deepStrictEqual(
          history
            .filter((entry) => entry.deployDrain?.state === "waiting")
            .map((entry) => entry.releaseId),
          [third],
          "only the held release shows the wait",
        );
        assert.lengthOf(notices(world, task.threadId), 1);
        // The bound runs from the first deploy, not the newest one.
        yield* TestClock.adjust(10 * MINUTE);
        yield* scheduler.drain;
        assert.lengthOf(deployThreads(world), 1);
        const running = Option.getOrThrow(yield* store.getRelease(third));
        assert.strictEqual(running.deployStatus, "running");
        assert.strictEqual(running.deployDrain?.state, "bound");
        assert.sameMembers(
          (running.deployExecution?.carriedReleases ?? []).map((entry) => entry.releaseId),
          [first, second],
        );
        yield* boards.submitDeployResult({
          threadId: running.deployThreadId!,
          status: "succeeded",
          summary: "Installed",
        });
        yield* scheduler.drain;
        assert.lengthOf(deployThreads(world), 1, "the older deploys never install");
        for (const id of [first, second]) {
          assert.notStrictEqual(
            Option.getOrThrow(yield* store.getRelease(id)).deployStatus,
            "running",
          );
        }
      }),
    ),
  );

  it.effect("installs at once when the owner turns the drain off mid-wait", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({ projectId, preInstallDrainMinutes: 120 });
        yield* startBackgroundTask(world, "Unity release build");
        const releaseId = yield* queueDeploy("v1.0.0");
        yield* scheduler.drain;
        assert.lengthOf(deployThreads(world), 0);
        yield* boards.updateBoard({ projectId, preInstallDrainMinutes: 1 });
        yield* TestClock.adjust(MINUTE);
        yield* scheduler.drain;
        assert.lengthOf(deployThreads(world), 1, "a shorter bound applies to the wait in progress");
        assert.strictEqual(
          Option.getOrThrow(yield* store.getRelease(releaseId)).deployDrain?.state,
          "bound",
        );
        const next = yield* queueDeploy("v1.0.1");
        yield* boards.updateBoard({ projectId, preInstallDrainMinutes: 120 });
        const running = Option.getOrThrow(yield* store.getRelease(releaseId));
        yield* boards.submitDeployResult({
          threadId: running.deployThreadId!,
          status: "succeeded",
          summary: "Installed",
        });
        const deployTurns = () =>
          turnStarts(world).filter((command) => isVibeDeployThreadId(command.threadId));
        yield* scheduler.drain;
        assert.lengthOf(deployThreads(world), 1, "the next deploy opens a fresh drain");
        assert.lengthOf(deployTurns(), 1, "the next deploy waits on the fresh drain");
        assert.strictEqual(Option.getOrThrow(yield* store.getRelease(next)).deployStatus, "queued");
        yield* boards.updateBoard({ projectId, preInstallDrainMinutes: 0 });
        yield* scheduler.drain;
        const nextRunning = Option.getOrThrow(yield* store.getRelease(next));
        assert.lengthOf(deployThreads(world), 1, "the next deploy reuses the project deploy chat");
        assert.lengthOf(deployTurns(), 2);
        assert.strictEqual(nextRunning.deployStatus, "running");
        assert.strictEqual(nextRunning.deployThreadId, running.deployThreadId);
        assert.strictEqual(nextRunning.deployDrain?.state, "off");
      }),
    ),
  );

  it.effect("shows one wait when deploys for two branches are held at once", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({ projectId, preInstallDrainMinutes: 30 });
        yield* startBackgroundTask(world, "Unity release build");
        const newer = yield* queueDeploy("v1.0.0");
        const queued = Option.getOrThrow(yield* store.getRelease(newer));
        const older = VibeReleaseId.make("drain-staging");
        yield* store.insertRelease({
          ...queued,
          releaseId: older,
          baseBranch: "staging",
          createdAt: "1969-12-31T23:00:00.000Z",
          shippedAt: "1969-12-31T23:00:00.000Z",
        });
        for (let pass = 0; pass < 3; pass++) {
          yield* scheduler.drain;
          yield* TestClock.adjust(MINUTE);
        }
        assert.lengthOf(deployThreads(world), 0);
        const waiting = (yield* boards.releaseHistory({ projectId })).releases
          .filter((entry) => entry.deployDrain?.state === "waiting")
          .map((entry) => entry.releaseId);
        assert.deepStrictEqual(waiting, [newer]);
        assert.strictEqual(
          Option.getOrThrow(yield* store.getDeployDrain(projectId)).releaseId,
          newer,
        );
      }),
    ),
  );

  for (const minutes of [0, 30]) {
    it.effect(`fails open when running work cannot be read (wait ${minutes} min)`, () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const sql = yield* SqlClient.SqlClient;
          yield* boards.updateBoard({ projectId, preInstallDrainMinutes: minutes });
          yield* startBackgroundTask(world, "Unity release build");
          yield* sql`DROP TABLE vibe_deploy_drains`;
          const releaseId = yield* queueDeploy("v1.0.0");
          yield* scheduler.drain;
          assert.lengthOf(deployThreads(world), 1, "a broken read never holds a deploy");
          const release = Option.getOrThrow(yield* store.getRelease(releaseId));
          assert.strictEqual(release.deployStatus, "running");
          assert.strictEqual(release.deployDrain?.state, "unavailable");
          assert.include(lastTurnStart(world).message.text, "could not read running Vibe work");
        }),
      ),
    );
  }

  it.effect("waits on a quiet provider task of a builder on this board without disturbing it", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({ projectId, preInstallDrainMinutes: 30 });
        const item = yield* startItem(world, "Long background benchmark");
        const workerThreadId = item.workerThreadId!;
        yield* settleTurn(world, {
          threadId: workerThreadId,
          messageId: item.promptMessageId!,
          state: "completed",
        });
        world.shells.set(workerThreadId, {
          ...world.shells.get(workerThreadId)!,
          session: {
            threadId: workerThreadId,
            status: "ready",
            providerName: "claudeAgent",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: DateTime.formatIso(yield* DateTime.now),
          },
        });
        // Only the provider still knows the task: it has been quiet for 45 min.
        world.liveBackgroundTaskThread = workerThreadId;
        yield* TestClock.adjust(45 * MINUTE);
        const releaseId = yield* queueDeploy("v1.0.0");
        yield* scheduler.drain;
        assert.lengthOf(deployThreads(world), 0);
        assert.lengthOf(notices(world, workerThreadId), 1);
        // The notice is an ordinary message: the item keeps working and is
        // neither retried, nudged for a hand-in nor sent to Needs you.
        yield* TestClock.adjust(Duration.millis(VIBE_NO_SUBMIT_GRACE_MS + 10_000));
        yield* scheduler.drain;
        const during = yield* getItem(item.itemId);
        assert.strictEqual(during.status, "working");
        assert.isNull(during.attention ?? null);
        assert.strictEqual(during.promptMessageId, item.promptMessageId);
        assert.lengthOf(notices(world, workerThreadId), 1);
        yield* TestClock.adjust(30 * MINUTE);
        yield* scheduler.drain;
        assert.lengthOf(deployThreads(world), 1);
        const release = Option.getOrThrow(yield* store.getRelease(releaseId));
        assert.strictEqual(release.deployDrain?.state, "bound");
        assert.deepStrictEqual(
          release.deployDrain?.entries.map((entry) => [entry.threadId, entry.label]),
          [[workerThreadId, "Background task"]],
        );
        const after = yield* getItem(item.itemId);
        assert.strictEqual(after.status, "working");
        assert.isNull(after.attention ?? null);
        // The chat is told the deploy is starting and to rerun missing work if interrupted.
        assert.include(
          lastTurnStartTo(world, workerThreadId).message.text,
          "rerun what is missing",
        );
        assert.notInclude(lastTurnStartTo(world, workerThreadId).message.text, "Solla restarts");
        world.liveBackgroundTaskThread = undefined;
      }),
    ),
  );

  it.effect("keeps the install scripts' restart-impact file current", () => {
    const world = newWorld();
    const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-impact-state-"));
    const config = Layer.succeed(ServerConfig, {
      stateDir,
      baseDir: stateDir,
      worktreesDir: NodePath.join(stateDir, "worktrees"),
      attachmentsDir: NodePath.join(stateDir, "attachments"),
    } as never);
    const read = () =>
      JSON.parse(NodeFS.readFileSync(NodePath.join(stateDir, "vibe-restart-impact.json"), "utf8"));
    return Effect.gen(function* () {
      yield* setUp;
      const scheduler = yield* VibeScheduler;
      const task = yield* startBackgroundTask(world, "Unity release build");
      yield* scheduler.drain;
      assert.deepStrictEqual(
        read().entries.map((entry: { label: string }) => entry.label),
        ["Unity release build"],
      );
      yield* task.finish;
      yield* scheduler.drain;
      assert.lengthOf(read().entries, 1, "checked at most every 15 seconds");
      yield* TestClock.adjust(15_000);
      yield* scheduler.drain;
      assert.lengthOf(read().entries, 0);
    }).pipe(
      Effect.provide(makeLayer(world).pipe(Layer.provideMerge(config))),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(stateDir, { recursive: true, force: true }))),
    );
  });

  for (const ahead of [true, false]) {
    it.effect(
      `${ahead ? "waits for" : "ignores"} another project's drain whose bound is ${ahead ? "ahead" : "past"}`,
      () =>
        deployRecoveryFixture((world) =>
          Effect.gen(function* () {
            const scheduler = yield* VibeScheduler;
            const store = yield* VibeStore;
            const sql = yield* SqlClient.SqlClient;
            yield* startBackgroundTask(world, "Unity release build");
            const nowMs = Date.parse(DateTime.formatIso(yield* DateTime.now));
            const other = {
              state: "waiting" as const,
              minutes: 30,
              startedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - 20 * MINUTE)),
              until: DateTime.formatIso(DateTime.makeUnsafe(nowMs + (ahead ? 10 : -1) * MINUTE)),
              entries: [],
              notifiedThreadIds: [],
            };
            yield* sql`INSERT INTO vibe_deploy_drains (project_id, started_at, release_id, drain_json)
              VALUES ('project-other', ${other.startedAt}, 'other-release', ${yield* encodeUnknownJson(other)})`;
            // This board's own wait is off: only the other project's drain holds it.
            const releaseId = yield* queueDeploy("v1.0.0");
            yield* scheduler.drain;
            if (!ahead) {
              assert.lengthOf(deployThreads(world), 1);
              return;
            }
            assert.lengthOf(
              deployThreads(world),
              0,
              "its restart would end the other drain's work",
            );
            const held = Option.getOrThrow(yield* store.getRelease(releaseId));
            assert.strictEqual(held.deployDrain?.state, "waiting");
            assert.strictEqual(held.deployDrain?.until, other.until);
            assert.strictEqual(held.deployDrain?.entries[0]?.label, "Unity release build");
            // The other drain closed (its deploy started, failed or was cancelled).
            yield* scheduler.drain;
            assert.lengthOf(deployThreads(world), 1);
            assert.strictEqual(
              Option.getOrThrow(yield* store.getRelease(releaseId)).deployDrain?.state,
              "off",
            );
          }),
        ),
    );
  }

  describe("on connected computers", () => {
    const studio = { environmentId: EnvironmentId.make("env-studio"), label: "Studio PC" };
    const garage = { environmentId: EnvironmentId.make("env-garage"), label: "Garage PC" };
    const work = (label: string, computer = studio): VibeRestartImpactEntry => ({
      threadId: ThreadId.make(`${VIBE_WORKER_THREAD_ID_PREFIX}remote-${label}:a`),
      role: "Builder",
      projectId: ProjectId.make("project-remote"),
      itemId: VibeItemId.make(`remote-${label}`),
      itemTitle: `Remote ${label}`,
      kind: "background-task",
      label,
      startedAt: "1970-01-01T00:00:00.000Z",
      environmentId: computer.environmentId,
    });
    type Answer = Effect.Success<ReturnType<VibeConnectedComputers["Service"]["check"]>>;
    type Asked = Parameters<VibeConnectedComputers["Service"]["check"]>;
    const running = (...entries: ReadonlyArray<VibeRestartImpactEntry>): Answer => ({
      kind: "running",
      entries,
    });

    /** Two connected computers whose answers a test changes as it goes. */
    const connect = (world: World, answers: Record<string, Answer>) => {
      const asked: Array<{ readonly environmentId: string; readonly request: Asked[1] }> = [];
      world.connected = {
        list: Effect.succeed([garage, studio]),
        check: (environmentId, request) =>
          Effect.sync(() => {
            asked.push({ environmentId, request });
            return answers[environmentId] ?? { kind: "offline" };
          }),
      };
      return asked;
    };
    const waitOn = (minutes: number, ...computers: ReadonlyArray<typeof studio>) =>
      Effect.flatMap(VibeBoards, (boards) =>
        boards.updateBoard({
          projectId,
          preInstallDrainMinutes: minutes,
          deployAlsoInstallsOn: computers.map((computer) => computer.environmentId),
        }),
      );
    /** One pass to ask, one to act on the answer. */
    const settle = Effect.flatMap(VibeScheduler, (scheduler) =>
      scheduler.drain.pipe(Effect.andThen(scheduler.drain)),
    );
    const drainOf = (releaseId: VibeReleaseId) =>
      Effect.flatMap(VibeStore, (store) =>
        store
          .getRelease(releaseId)
          .pipe(Effect.map((release) => Option.getOrThrow(release).deployDrain)),
      );
    const deployPrompt = (world: World, releaseId: VibeReleaseId) =>
      Effect.flatMap(VibeStore, (store) =>
        store
          .getRelease(releaseId)
          .pipe(
            Effect.map(
              (release) =>
                lastTurnStartTo(world, Option.getOrThrow(release).deployThreadId!).message.text,
            ),
          ),
      );

    it.effect("saves chosen computers with their names and refuses unknown ones", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const answers = {};
          connect(world, answers);
          assert.isUndefined((yield* boards.snapshot(projectId)).board.deployAlsoInstallsOn);
          yield* waitOn(30, studio, studio);
          const preview = yield* boards.releasePreview(projectId);
          assert.deepStrictEqual(preview.deployAlsoInstallsOn, [studio]);
          assert.deepStrictEqual(preview.connectedComputers, [garage, studio]);
          const refused = yield* boards
            .updateBoard({
              projectId,
              deployAlsoInstallsOn: [EnvironmentId.make("env-stranger")],
            })
            .pipe(Effect.flip);
          assert.include(refused.message, "not connected");

          // A saved computer that is offline keeps its name, and can be removed.
          world.connected = { ...world.connected!, list: Effect.succeed([]) };
          yield* waitOn(30, studio);
          assert.deepStrictEqual((yield* boards.snapshot(projectId)).board.deployAlsoInstallsOn, [
            studio,
          ]);
          yield* waitOn(30);
          assert.deepStrictEqual(
            (yield* boards.snapshot(projectId)).board.deployAlsoInstallsOn,
            [],
          );
        }),
      ),
    );

    it.effect("waits for work that runs only on the other computer", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const answers = { [studio.environmentId]: running(work("render")) };
          const asked = connect(world, answers);
          yield* waitOn(30, studio);
          const releaseId = yield* queueDeploy("v1.0.0");
          yield* scheduler.drain;
          assert.lengthOf(deployThreads(world), 0, "the first answer is still on its way");
          assert.isUndefined((yield* drainOf(releaseId)) ?? undefined);
          yield* scheduler.drain;
          assert.lengthOf(deployThreads(world), 0);
          const waiting = yield* drainOf(releaseId);
          assert.strictEqual(waiting?.state, "waiting");
          assert.deepStrictEqual(waiting?.computers, [studio]);
          assert.strictEqual(waiting?.entries[0]?.environmentId, studio.environmentId);
          assert.strictEqual(
            Date.parse(waiting!.until!) - Date.parse(waiting!.startedAt),
            30 * MINUTE,
          );
          assert.lengthOf(turnStarts(world), 0, "its chats are told there, not here");

          // Every question of one wait carries the same id and deadline.
          yield* TestClock.adjust(5 * MINUTE);
          yield* settle;
          assert.lengthOf(asked, 2, "asked again only when the answer is due");
          assert.deepStrictEqual(asked[1], asked[0]);
          assert.strictEqual(asked[0]!.request.until, waiting?.until);
          assert.strictEqual(asked[0]!.request.release, "v1.0.0");

          answers[studio.environmentId] = running({ ...work("gradle"), leftover: true });
          yield* TestClock.adjust(MINUTE);
          yield* settle;
          assert.lengthOf(deployThreads(world), 1, "a possibly orphaned process never holds");
          const cleared = yield* drainOf(releaseId);
          assert.strictEqual(cleared?.state, "cleared");
          assert.deepStrictEqual(cleared?.notifiedThreadIds, [work("render").threadId]);
          assert.include(yield* deployPrompt(world, releaseId), " on Studio PC: ");
          assert.isTrue(Option.isNone(yield* store.getDeployDrain(projectId)));
          assert.isFalse(asked.some(({ request }) => request.until === null));
        }),
      ),
    );

    it.effect("holds until work on both computers ends, telling only the chat here", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const answers = {
            [studio.environmentId]: running(work("render")),
            [garage.environmentId]: running(),
          };
          connect(world, answers);
          yield* waitOn(30, studio, garage);
          const task = yield* startBackgroundTask(world, "Unity release build");
          const releaseId = yield* queueDeploy("v1.0.0");
          yield* settle;
          assert.deepStrictEqual(
            (yield* drainOf(releaseId))?.entries.map((entry) => [entry.label, entry.environmentId]),
            [
              ["Unity release build", undefined],
              ["render", studio.environmentId],
            ],
          );
          assert.lengthOf(notices(world, task.threadId), 1);
          assert.lengthOf(turnStarts(world), 1);

          yield* task.finish;
          yield* settle;
          assert.lengthOf(deployThreads(world), 0, "the other computer still works");
          answers[studio.environmentId] = running();
          yield* TestClock.adjust(MINUTE);
          yield* settle;
          assert.lengthOf(deployThreads(world), 1);
          assert.strictEqual((yield* drainOf(releaseId))?.state, "cleared");
          assert.include(
            yield* deployPrompt(world, releaseId),
            'running on this computer or on "Studio PC", "Garage PC".',
          );
        }),
      ),
    );

    it.effect("starts at the one deadline across a restart and tells the other computer", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const answers = { [studio.environmentId]: running(work("render")) };
          const asked = connect(world, answers);
          yield* waitOn(20, studio);
          const releaseId = yield* queueDeploy("v1.0.0");
          yield* settle;
          yield* TestClock.adjust(20 * MINUTE - 1);
          const restarted = yield* makeScheduler;
          yield* restarted.drain;
          yield* restarted.drain;
          assert.lengthOf(deployThreads(world), 0);
          yield* TestClock.adjust(1);
          yield* restarted.drain;
          assert.lengthOf(deployThreads(world), 1);
          const bound = yield* drainOf(releaseId);
          assert.strictEqual(bound?.state, "bound");
          assert.deepStrictEqual(bound?.computers, [studio]);
          const starting = asked.filter(({ request }) => request.until === null);
          assert.lengthOf(starting, 1);
          assert.strictEqual(starting[0]!.environmentId, studio.environmentId);
          assert.strictEqual(new Set(asked.map(({ request }) => request.waitId)).size, 1);
          assert.include(
            yield* deployPrompt(world, releaseId),
            'Builder chat of \\"Remote render\\" on Studio PC: background task render',
          );
        }),
      ),
    );

    it.effect("keeps the last known work of a computer that goes offline, up to the deadline", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const answers: Record<string, Answer> = {
            [studio.environmentId]: running(work("render")),
          };
          connect(world, answers);
          yield* waitOn(20, studio);
          const releaseId = yield* queueDeploy("v1.0.0");
          yield* settle;
          answers[studio.environmentId] = { kind: "offline" };
          yield* TestClock.adjust(MINUTE);
          yield* settle;
          const vanished = yield* drainOf(releaseId);
          assert.strictEqual(vanished?.state, "waiting");
          assert.deepStrictEqual(vanished?.computers, [{ ...studio, unavailable: true }]);
          assert.strictEqual(vanished?.entries[0]?.label, "render");

          // A restart keeps the list too: it was saved with the wait.
          yield* TestClock.adjust(10 * MINUTE);
          const restarted = yield* makeScheduler;
          yield* restarted.drain;
          yield* restarted.drain;
          assert.lengthOf(deployThreads(world), 0);

          yield* TestClock.adjust(9 * MINUTE);
          yield* restarted.drain;
          assert.lengthOf(deployThreads(world), 1, "it never blocks past the deadline");
          const bound = yield* drainOf(releaseId);
          assert.strictEqual(bound?.state, "bound");
          assert.deepStrictEqual(bound?.computers, [{ ...studio, unavailable: true }]);
          assert.include(
            yield* deployPrompt(world, releaseId),
            'Running Vibe work on "Studio PC" could not be read',
          );
        }),
      ),
    );

    it.effect("gives a computer that never answers two minutes, then starts", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          connect(world, {});
          yield* waitOn(30, studio);
          const releaseId = yield* queueDeploy("v1.0.0");
          yield* settle;
          const waiting = yield* drainOf(releaseId);
          assert.strictEqual(waiting?.state, "waiting");
          assert.deepStrictEqual(waiting?.entries, []);
          assert.strictEqual(
            Date.parse(waiting!.until!) - Date.parse(waiting!.startedAt),
            2 * MINUTE,
          );
          yield* TestClock.adjust(2 * MINUTE - 1);
          yield* settle;
          assert.lengthOf(deployThreads(world), 0);
          yield* TestClock.adjust(1);
          yield* settle;
          assert.lengthOf(deployThreads(world), 1);
          const started = yield* drainOf(releaseId);
          assert.strictEqual(started?.state, "cleared");
          assert.deepStrictEqual(started?.computers, [{ ...studio, unavailable: true }]);
          const prompt = yield* deployPrompt(world, releaseId);
          assert.include(prompt, "were running on this computer.");
          assert.include(prompt, 'Running Vibe work on "Studio PC" could not be read');
        }),
      ),
    );

    it.effect("does not wait for a computer whose version cannot answer", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          connect(world, { [studio.environmentId]: { kind: "unsupported" } });
          yield* waitOn(30, studio);
          const releaseId = yield* queueDeploy("v1.0.0");
          yield* settle;
          assert.lengthOf(deployThreads(world), 1);
          assert.deepStrictEqual((yield* drainOf(releaseId))?.computers, [
            { ...studio, unavailable: true },
          ]);
        }),
      ),
    );

    it.effect("starts at once and asks nobody when the owner sets the wait to 0", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const asked = connect(world, { [studio.environmentId]: running(work("render")) });
          yield* waitOn(120, studio);
          const releaseId = yield* queueDeploy("v1.0.0");
          yield* settle;
          assert.lengthOf(deployThreads(world), 0);
          const before = asked.length;
          yield* waitOn(0, studio);
          yield* TestClock.adjust(MINUTE);
          yield* settle;
          assert.lengthOf(deployThreads(world), 1);
          assert.lengthOf(asked, before);
          const drain = yield* drainOf(releaseId);
          assert.strictEqual(drain?.state, "off");
          assert.isUndefined(drain?.computers);
        }),
      ),
    );

    for (const shared of [true, false]) {
      it.effect(
        `${shared ? "waits for" : "ignores"} another project's drain on ${shared ? "a computer both install on" : "a computer only it installs on"}`,
        () =>
          deployRecoveryFixture((world) =>
            Effect.gen(function* () {
              const scheduler = yield* VibeScheduler;
              const sql = yield* SqlClient.SqlClient;
              connect(world, {});
              yield* waitOn(0, shared ? studio : garage);
              const nowMs = Date.parse(DateTime.formatIso(yield* DateTime.now));
              const other = {
                state: "waiting" as const,
                minutes: 30,
                startedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
                until: DateTime.formatIso(DateTime.makeUnsafe(nowMs + 30 * MINUTE)),
                entries: [work("render")],
                notifiedThreadIds: [],
                computers: [studio],
              };
              yield* sql`INSERT INTO vibe_deploy_drains (project_id, started_at, release_id, drain_json)
                VALUES ('project-other', ${other.startedAt}, 'other-release', ${yield* encodeUnknownJson(other)})`;
              const releaseId = yield* queueDeploy("v1.0.0");
              yield* scheduler.drain;
              assert.lengthOf(deployThreads(world), shared ? 0 : 1);
              if (!shared) return;
              const held = yield* drainOf(releaseId);
              assert.strictEqual(held?.until, other.until);
              assert.deepStrictEqual(held?.computers, [studio]);
              assert.strictEqual(held?.entries[0]?.label, "render");
            }),
          ),
      );
    }

    it.effect("starts a fresh deadline for work that begins after an empty wait", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          connect(world, { [studio.environmentId]: running() });
          yield* waitOn(20, studio);
          const startedAt = DateTime.formatIso(yield* DateTime.now);
          // A wait found nothing, but its deploy could not start then.
          const releaseId = yield* queueDeploy("v1.0.0");
          yield* store.openDeployDrain(projectId, startedAt);
          yield* store.updateDeployDrain(projectId, releaseId, {
            state: "cleared",
            minutes: 20,
            startedAt: startedAt as VibeDeployDrain["startedAt"],
            until: null,
            entries: [],
            notifiedThreadIds: [],
          });
          yield* TestClock.adjust(60 * MINUTE);
          yield* startBackgroundTask(world, "Unity release build");
          yield* scheduler.drain;
          assert.lengthOf(deployThreads(world), 0, "the old deadline does not apply");
          const waiting = yield* drainOf(releaseId);
          assert.strictEqual(Date.parse(waiting!.startedAt) - Date.parse(startedAt), 60 * MINUTE);
        }),
      ),
    );

    it.effect("tells its own chats once about a deploy on another computer", () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const task = yield* startBackgroundTask(world, "Unity release build");
          const leftover = yield* startLeftoverDaemon(world);
          const request = {
            waitId: "a".repeat(40),
            projectTitle: "Acme",
            computer: "Studio Mac",
            release: "v1.0.0",
            minutes: 20,
            until: "2026-01-01T00:20:00.000Z",
          };
          const turns = () =>
            turnStarts(world).filter((command) => command.threadId === task.threadId);
          const entries = yield* scheduler.answerConnectedDeploy(request);
          assert.deepStrictEqual(
            entries.map((entry) => [entry.threadId, entry.leftover ?? false]),
            [
              [task.threadId, false],
              [leftover.threadId, true],
            ],
          );
          yield* scheduler.drain;
          assert.lengthOf(turns(), 1);
          const pending = turns()[0]!;
          assert.include(
            pending.message.text,
            'A deploy of "Acme" on "Studio Mac", which also installs on this computer, is scheduled to start by 2026-01-01T00:20:00.000Z',
          );
          yield* scheduler.answerConnectedDeploy(request);
          yield* scheduler.drain;
          assert.lengthOf(turns(), 1, "told once per wait");
          // After a restart the command id is unchanged, so its receipt drops the repeat.
          const restarted = yield* makeScheduler;
          yield* restarted.answerConnectedDeploy(request);
          yield* restarted.drain;
          assert.deepStrictEqual(
            [...new Set(turns().map((command) => command.commandId))],
            [pending.commandId],
          );

          for (let repeat = 0; repeat < 2; repeat++) {
            yield* scheduler.answerConnectedDeploy({ ...request, until: null });
            yield* scheduler.drain;
          }
          assert.lengthOf(
            turns().filter((command) => command.message.text.includes("is starting now")),
            1,
          );
          const notes = (yield* store.listItemNotes(task.itemId, 20)).filter((entry) =>
            entry.text.includes("pre-install drain ran out"),
          );
          assert.lengthOf(notes, 1);
          assert.include(notes[0]!.text, '"v1.0.0" on "Studio Mac", which also installs here,');
          assert.lengthOf(leftover.turns(), 0);
        }),
      ),
    );
  });

  it.effect("closes a drain whose deploy was cancelled so the next one waits in full", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        yield* boards.updateBoard({ projectId, preInstallDrainMinutes: 30 });
        yield* startBackgroundTask(world, "Unity release build");
        const releaseId = yield* queueDeploy("v1.0.0");
        yield* scheduler.drain;
        assert.isTrue(Option.isSome(yield* store.getDeployDrain(projectId)));
        const held = Option.getOrThrow(yield* store.getRelease(releaseId));
        yield* store.saveRelease({ ...held, deployStatus: "failed", deployError: "Cancelled" });
        yield* scheduler.drain;
        assert.isTrue(Option.isNone(yield* store.getDeployDrain(projectId)));
        assert.isUndefined(
          (yield* boards.releaseHistory({ projectId })).releases.find(
            (entry) => entry.releaseId === releaseId,
          )?.deployDrain,
        );
      }),
    ),
  );
});
