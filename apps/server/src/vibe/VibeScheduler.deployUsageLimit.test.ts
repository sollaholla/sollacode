// @effect-diagnostics nodeBuiltinImport:off - Uses a throwaway temp git repository for deploy scheduler tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  CommandId,
  EventId,
  IsoDateTime,
  ProviderDriverKind,
  ProviderInstanceId,
  TurnId,
  VibeReleaseId,
  type ModelSelection,
  type OrchestrationEvent,
  type ServerProvider,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { missingSharedReply } from "../provider/Errors.ts";
import { ProviderRegistry } from "../provider/Services/ProviderRegistry.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { VibeStore, type VibeReleaseRecord } from "../persistence/Services/VibeStore.ts";
import { makeInitialReleaseRecord, VibeBoards } from "./VibeBoards.ts";
import {
  VIBE_RESTART_RESUME_GRACE_MS,
  VIBE_TURN_ERROR_GRACE_MS,
  VibeScheduler,
  shouldWakeVibeSchedulerForEvent,
} from "./VibeScheduler.ts";
import {
  deployRecoveryFixture,
  drainSettled,
  getItem,
  gitOutput,
  launchTestDeploy,
  makeLayer,
  model,
  newWorld,
  projectId,
  runGit,
  setUp,
  settleTurn,
  startItem,
  turnStarts,
  type World,
} from "./VibeScheduler.test-fixture.ts";

const fallbackModel: ModelSelection = {
  instanceId: ProviderInstanceId.make("alt-provider"),
  model: "alt-model",
};

const boardDeployModel: ModelSelection = {
  instanceId: ProviderInstanceId.make("board-deploy-provider"),
  model: "board-deploy-model",
};

const releaseFallbackModel: ModelSelection = {
  instanceId: ProviderInstanceId.make("release-fallback-provider"),
  model: "release-fallback-model",
};

const drainErrorGrace = Effect.gen(function* () {
  const scheduler = yield* VibeScheduler;
  yield* scheduler.drain;
  yield* TestClock.adjust(Duration.millis(VIBE_TURN_ERROR_GRACE_MS + 1_000));
  yield* scheduler.drain;
});

const getRelease = (releaseId: VibeReleaseId) =>
  Effect.gen(function* () {
    const store = yield* VibeStore;
    return Option.getOrThrow(yield* store.getRelease(releaseId));
  });

const makeProviderWithHeadroom = (instanceId: string, displayName: string): ServerProvider =>
  ({
    driver: ProviderDriverKind.make("codex"),
    instanceId: ProviderInstanceId.make(instanceId),
    displayName,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated", label: "Work" },
    models: [],
    capabilities: { sessionModelSwitch: "in-session" },
    checkedAt: "2026-12-28T12:00:00.000Z",
    version: "1.0.0",
    slashCommands: [],
    skills: [],
  }) as unknown as ServerProvider;

const withDeployRepo = <A, E>(
  test: (
    world: World,
  ) => Effect.Effect<
    A,
    E,
    VibeBoards | VibeScheduler | VibeStore | SqlClient.SqlClient | OrchestrationEngineService
  >,
  extraLayer?: Layer.Layer<ProviderRegistry>,
) => {
  const world = newWorld();
  const scratch = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-deploy-usage-limit-")),
  );
  const repo = NodePath.join(scratch, "repo");
  NodeFS.mkdirSync(repo);
  const git = (...args: Array<string>) => {
    const result = runGit(repo, args);
    assert.strictEqual(result.exitCode, 0, result.stderr);
  };
  git("init", "--initial-branch=main");
  git("config", "user.name", "Test Author");
  git("config", "user.email", "work@example.com");
  git("config", "commit.gpgsign", "false");
  git("commit", "--allow-empty", "--message", "initial");
  world.workspaceRoot = repo;
  const baseLayer = makeLayer(world, { realGit: true });
  const providedLayer = extraLayer ? Layer.provideMerge(baseLayer, extraLayer) : baseLayer;
  return Effect.gen(function* () {
    const boards = yield* setUp;
    yield* boards.updateBoard({
      projectId,
      maxConcurrentAgents: 2,
      autoReleaseReview: false,
      deployPrompt: "Run deploy verification.",
    });
    return yield* test(world);
  }).pipe(
    Effect.provide(providedLayer),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(scratch, { recursive: true, force: true }))),
  );
};

describe("VibeScheduler Deploy Agent usage-limit pause and resume", () => {
  it.effect(
    "C1a + C2: usage-locked current-turn error pauses deploy in place with no failed status, no recovery item, no paused board items, older queued deploys unheld, and no auto-failover",
    () =>
      withDeployRepo(
        (world) =>
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;
            const store = yield* VibeStore;

            yield* boards.updateBoard({
              projectId,
              deployQueuePolicy: "newest",
              deployPrompt: "Run deploy verification.",
            });

            // Start an active board item so we prove it is NOT paused when deploy hits a usage limit.
            const activeItem = yield* startItem(world, "Keep working during deploy pause");
            assert.strictEqual(activeItem.status, "working");

            // Insert an older shipped release whose commit is NOT an ancestor of main (so newest policy
            // keeps it queued behind the newer running deploy instead of superseding it, and would hold
            // it to approval-required if the newer deploy failed).
            const headSha = gitOutput(world.workspaceRoot, "rev-parse", "HEAD");
            const now = DateTime.formatIso(yield* DateTime.now);
            const olderReleaseId = VibeReleaseId.make("release-older-queued");
            yield* store.insertRelease({
              ...makeInitialReleaseRecord({
                releaseId: olderReleaseId,
                projectId,
                workspaceRoot: world.workspaceRoot,
                baseBranch: "main",
                releaseVersion: "v0.1.10" as VibeReleaseRecord["releaseVersion"],
                status: "shipped",
                autoApproved: false,
                itemIds: [],
                itemTitles: [],
                landedCommits: ["000000000000000000000000000000000000dead"],
                createdAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
                shippedAt: IsoDateTime.make("2026-01-01T00:00:00.000Z"),
              }),
            });

            // Launch a newer running deploy (v0.1.11).
            const newerReleaseId = VibeReleaseId.make("release-newer-running");
            yield* store.insertRelease(
              makeInitialReleaseRecord({
                releaseId: newerReleaseId,
                projectId,
                workspaceRoot: world.workspaceRoot,
                baseBranch: "main",
                releaseVersion: "v0.1.11" as VibeReleaseRecord["releaseVersion"],
                status: "shipped",
                autoApproved: false,
                itemIds: [],
                itemTitles: [],
                landedCommits: [headSha],
                createdAt: now,
                shippedAt: now,
              }),
            );
            yield* boards.deployRelease({ releaseId: newerReleaseId });
            yield* scheduler.drain;

            const running = yield* getRelease(newerReleaseId);
            assert.strictEqual(running.deployStatus, "running");
            assert.ok(running.deployThreadId && running.deployPromptMessageId);

            // Queue another deploy on a separate branch so it stays queued behind the project's running deploy claim.
            const queuedBehindId = VibeReleaseId.make("release-queued-behind");
            yield* store.insertRelease({
              ...makeInitialReleaseRecord({
                releaseId: queuedBehindId,
                projectId,
                workspaceRoot: world.workspaceRoot,
                baseBranch: "release-next",
                releaseVersion: "v0.1.12" as VibeReleaseRecord["releaseVersion"],
                status: "shipped",
                autoApproved: false,
                itemIds: [],
                itemTitles: [],
                landedCommits: [],
                createdAt: now,
                shippedAt: now,
              }),
              deployStatus: "queued",
              deployExecution: running.deployExecution ?? null,
            });
            // Also queue an older deploy in the same scope (not superseded because newer already started).
            yield* store.saveRelease({
              ...(yield* getRelease(olderReleaseId)),
              deployStatus: "queued",
              deployExecution: running.deployExecution ?? null,
            });

            // Simulate the Deploy Agent hitting a provider usage limit on its current turn.
            yield* settleTurn(world, {
              threadId: running.deployThreadId,
              messageId: running.deployPromptMessageId,
              state: "error",
              lastError: "You've hit your usage limit. Resets at 5pm.",
            });
            const deployTurnStartsBefore = turnStarts(world).filter(
              (cmd) => cmd.threadId === running.deployThreadId,
            ).length;
            yield* drainSettled;

            // 1. Release stays un-failed in paused state, with no deployCompletedAt.
            const paused = yield* getRelease(newerReleaseId);
            assert.strictEqual(paused.deployStatus, "running");
            assert.isNull(paused.deployCompletedAt);
            assert.strictEqual(paused.deployPaused?.reason, "usage-limit");
            assert.include(paused.deployPaused?.message ?? "", "usage limit");
            assert.include(paused.deployPaused?.message ?? "", "Backup Provider (backup-provider)");

            // 2. No deploy-resolution item is created, and the active item is NOT paused.
            const items = yield* store.listItems(projectId);
            assert.isFalse(
              items.some((item) => item.itemId.startsWith("deploy-resolution-")),
              "must not spawn a deploy-resolution hold item",
            );
            assert.strictEqual((yield* getItem(activeItem.itemId)).status, "working");

            // 3. Older queued deploys are NOT held to approval-required, and queued deploys stay queued behind the paused claim.
            assert.strictEqual((yield* getRelease(olderReleaseId)).deployStatus, "queued");
            assert.strictEqual((yield* getRelease(queuedBehindId)).deployStatus, "queued");

            // 4. Overview & release history surface the public paused sub-state (stripping internal fields) and omit activeDeploy ETA.
            const overview = yield* boards.overview;
            const summary = overview.boards.find((entry) => entry.projectId === projectId);
            assert.strictEqual(summary?.pausedDeploys?.length, 1);
            assert.strictEqual(summary?.pausedDeploys?.[0]?.releaseId, newerReleaseId);
            assert.strictEqual(summary?.pausedDeploys?.[0]?.reason, "usage-limit");
            assert.isUndefined(summary?.activeDeploy);

            const history = (yield* boards.releaseHistory({ projectId })).releases;
            const historyEntry = history.find((entry) => entry.releaseId === newerReleaseId);
            assert.strictEqual(historyEntry?.deployStatus, "running");
            assert.strictEqual(historyEntry?.deployPaused?.reason, "usage-limit");
            assert.isUndefined(
              (historyEntry?.deployPaused as Record<string, unknown> | undefined)
                ?.threadModelSelection,
            );

            // 5. C2: Subsequent drains do NOT automatically switch models/providers or start new deploy turns.
            yield* TestClock.adjust(Duration.minutes(10));
            yield* scheduler.drain;
            yield* scheduler.drain;
            assert.strictEqual(
              turnStarts(world).filter((cmd) => cmd.threadId === running.deployThreadId).length,
              deployTurnStartsBefore,
            );
            const stillPaused = yield* getRelease(newerReleaseId);
            assert.strictEqual(stillPaused.deployStatus, "running");
            assert.strictEqual(stillPaused.deployPaused?.reason, "usage-limit");
            assert.deepStrictEqual(world.shells.get(running.deployThreadId)?.modelSelection, model);
          }),
        Layer.mock(ProviderRegistry)({
          getProviders: Effect.succeed([
            makeProviderWithHeadroom("backup-provider", "Backup Provider"),
          ]),
        }),
      ),
  );

  it.effect(
    "C1b: owner switches the paused deploy chat model -> same deploy chat resumes with continue-where-you-left-off prompt and proceeds to normal result without consuming nudge or retry budgets",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const engine = yield* OrchestrationEngineService;

          const { releaseId, threadId, messageId } = yield* launchTestDeploy("v0.2.0");
          const initial = yield* getRelease(releaseId);
          assert.strictEqual(initial.deployPromptAttempts, 1);
          assert.isNull(initial.deployNudgedAt);

          // Pause on current-turn usage limit.
          yield* settleTurn(world, {
            threadId,
            messageId,
            state: "error",
            lastError: "Rate limit exceeded (429): usage limit reached.",
          });
          yield* drainSettled;

          const paused = yield* getRelease(releaseId);
          assert.strictEqual(paused.deployStatus, "running");
          assert.strictEqual(paused.deployPaused?.reason, "usage-limit");

          // Verify thread.meta-updated wakes the scheduler for deploy chats.
          assert.isTrue(
            shouldWakeVibeSchedulerForEvent({
              type: "thread.meta-updated",
              eventId: EventId.make("ev-meta-1"),
              aggregateKind: "thread",
              aggregateId: threadId,
              sequence: 1,
              occurredAt: "2026-12-28T12:00:00.000Z",
              commandId: null,
              causationEventId: null,
              correlationId: null,
              metadata: {},
              payload: { threadId, modelSelection: fallbackModel },
            } as unknown as OrchestrationEvent),
          );

          // Owner switches the deploy chat's model directly.
          yield* engine.dispatch({
            type: "thread.meta.update",
            commandId: CommandId.make("owner-switch-deploy-chat-model"),
            threadId,
            modelSelection: fallbackModel,
          });
          yield* scheduler.drain;

          const resumed = yield* getRelease(releaseId);
          assert.strictEqual(resumed.deployStatus, "running");
          assert.isNull(resumed.deployPaused ?? null);
          assert.strictEqual(resumed.deployThreadId, threadId, "must resume the SAME deploy chat");
          assert.notStrictEqual(resumed.deployPromptMessageId, messageId);
          assert.isNull(resumed.deployNudgedAt, "resuming must not consume deployNudgedAt");
          assert.strictEqual(
            resumed.deployPromptAttempts,
            1,
            "resuming must not consume prompt-retry budget",
          );
          assert.deepStrictEqual(resumed.deployExecution?.modelSelection, fallbackModel);

          const deployStarts = turnStarts(world).filter((cmd) => cmd.threadId === threadId);
          assert.strictEqual(deployStarts.length, 2);
          const resumeTurn = deployStarts[1]!;
          assert.deepStrictEqual(resumeTurn.modelSelection, fallbackModel);
          assert.include(resumeTurn.message.text, "continue where you left off");
          assert.include(resumeTurn.message.text, "Do not redo finished gates");
          assert.include(resumeTurn.message.text, "Run deploy verification.");

          // Deploy Agent finishes and submits a normal succeeded result.
          yield* boards.submitDeployResult({
            threadId,
            status: "succeeded",
            summary: "Verified CI & simulator gates already passed; finished release publish.",
          });
          const done = yield* getRelease(releaseId);
          assert.strictEqual(done.deployStatus, "succeeded");
          assert.isNull(done.deployPaused ?? null);
          assert.ok(done.deployCompletedAt);
        }),
      ),
  );

  it.effect(
    "a resumed deploy that carries an earlier merge restates the current and carried item titles",
    () =>
      withDeployRepo((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;
          const engine = yield* OrchestrationEngineService;
          yield* boards.updateBoard({ projectId, deployQueuePolicy: "newest" });

          const carriedId = VibeReleaseId.make("release-carried");
          const currentId = VibeReleaseId.make("release-current");
          for (const [releaseId, version, title] of [
            [carriedId, "v0.3.0", "Add opt-in indoor sensor mode"],
            [currentId, "v0.3.1", "Refine status pill spacing"],
          ] as const) {
            const item = yield* boards.createItem({ projectId, title, description: title });
            const commit = runGit(world.workspaceRoot, [
              "commit",
              "--allow-empty",
              "--message",
              title,
            ]);
            assert.strictEqual(commit.exitCode, 0, commit.stderr);
            const now = DateTime.formatIso(yield* DateTime.now);
            yield* store.insertRelease(
              makeInitialReleaseRecord({
                releaseId,
                projectId,
                workspaceRoot: world.workspaceRoot,
                baseBranch: "main",
                releaseVersion: version as VibeReleaseRecord["releaseVersion"],
                status: "shipped",
                autoApproved: false,
                itemIds: [item.itemId],
                itemTitles: [title],
                landedCommits: [gitOutput(world.workspaceRoot, "rev-parse", "HEAD")],
                createdAt: now,
                shippedAt: now,
              }),
            );
            yield* boards.deployRelease({ releaseId });
          }
          yield* scheduler.drain;

          const running = yield* getRelease(currentId);
          const threadId = running.deployThreadId;
          assert.ok(threadId && running.deployPromptMessageId);
          assert.deepStrictEqual(
            running.deployExecution?.carriedReleases?.map((entry) => entry.releaseId),
            [carriedId],
          );

          yield* settleTurn(world, {
            threadId,
            messageId: running.deployPromptMessageId,
            state: "error",
            lastError: "You've hit your usage limit.",
          });
          yield* drainSettled;
          assert.strictEqual((yield* getRelease(currentId)).deployPaused?.reason, "usage-limit");

          yield* engine.dispatch({
            type: "thread.meta.update",
            commandId: CommandId.make("owner-switch-carried-deploy-model"),
            threadId,
            modelSelection: fallbackModel,
          });
          yield* scheduler.drain;

          const resumeText = turnStarts(world).findLast((cmd) => cmd.threadId === threadId)!.message
            .text;
          assert.include(resumeText, "continue where you left off");
          assert.include(resumeText, "  - Refine status pill spacing");
          assert.include(resumeText, "  - Add opt-in indoor sensor mode");
        }),
      ),
  );

  it.effect(
    "C1b (board model fallback chain): changing the effective board deploy model re-resolves from board settings and resumes the same deploy chat",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;

          const { releaseId, threadId, messageId } = yield* launchTestDeploy("v0.2.1");

          yield* settleTurn(world, {
            threadId,
            messageId,
            state: "error",
            lastError: "You've hit your usage limit.",
          });
          yield* drainSettled;
          assert.strictEqual((yield* getRelease(releaseId)).deployPaused?.reason, "usage-limit");

          // Change releaseModelSelection while deployModelSelection is null -> effective deploy model changes via fallback chain!
          yield* boards.updateBoard({
            projectId,
            releaseModelSelection: releaseFallbackModel,
          });
          yield* scheduler.drain;

          const resumedViaFallback = yield* getRelease(releaseId);
          assert.isNull(resumedViaFallback.deployPaused ?? null);
          assert.strictEqual(resumedViaFallback.deployThreadId, threadId);
          assert.deepStrictEqual(
            resumedViaFallback.deployExecution?.modelSelection,
            releaseFallbackModel,
          );
          assert.deepStrictEqual(world.shells.get(threadId)?.modelSelection, releaseFallbackModel);

          // Hit usage limit a second time, then switch explicit deployModelSelection.
          yield* settleTurn(world, {
            threadId,
            messageId: resumedViaFallback.deployPromptMessageId!,
            state: "error",
            lastError: "Quota exceeded (429).",
          });
          yield* drainSettled;
          assert.strictEqual((yield* getRelease(releaseId)).deployPaused?.reason, "usage-limit");

          yield* boards.updateBoard({
            projectId,
            deployModelSelection: boardDeployModel,
          });
          yield* scheduler.drain;

          const resumedViaDeployModel = yield* getRelease(releaseId);
          assert.isNull(resumedViaDeployModel.deployPaused ?? null);
          assert.strictEqual(resumedViaDeployModel.deployThreadId, threadId);
          assert.deepStrictEqual(
            resumedViaDeployModel.deployExecution?.modelSelection,
            boardDeployModel,
          );
          assert.deepStrictEqual(world.shells.get(threadId)?.modelSelection, boardDeployModel);
        }),
      ),
  );

  it.effect(
    "C1b (explicit resume): owner clicking Resume deploy resumes the same deploy chat once usage recovers",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;

          const { releaseId, threadId, messageId } = yield* launchTestDeploy("v0.2.2");
          yield* settleTurn(world, {
            threadId,
            messageId,
            state: "error",
            lastError: "You've hit your usage limit.",
          });
          yield* drainSettled;

          const paused = yield* getRelease(releaseId);
          assert.ok(paused.deployPaused);

          yield* boards.resumePausedDeploy({
            projectId,
            releaseId,
            expectedPausedAt: paused.deployPaused.at,
          });
          yield* scheduler.drain;

          const resumed = yield* getRelease(releaseId);
          assert.strictEqual(resumed.deployStatus, "running");
          assert.isNull(resumed.deployPaused ?? null);
          assert.strictEqual(resumed.deployThreadId, threadId);
          assert.notStrictEqual(resumed.deployPromptMessageId, messageId);
        }),
      ),
  );

  it.effect(
    "C1c: a stale usage-locked lastError from an earlier turn on a reused deploy chat does not trigger a pause",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;

          const { releaseId, threadId, messageId } = yield* launchTestDeploy("v0.3.0");
          const earlierIso = DateTime.formatIso(yield* DateTime.now);

          // Advance clock so the current deploy turn starts AFTER the stale session error timestamp.
          yield* TestClock.adjust(Duration.minutes(2));
          const laterIso = DateTime.formatIso(yield* DateTime.now);

          // Case 1: Current turn completed without submitting, while an old session error from an earlier turn lingers.
          yield* sql`
            INSERT INTO projection_turns
              (thread_id, turn_id, pending_message_id, state, requested_at, checkpoint_files_json)
            VALUES (${threadId}, ${`turn-${messageId}`}, ${messageId}, 'completed', ${laterIso}, '[]')
          `;
          const shell = world.shells.get(threadId)!;
          world.shells.set(threadId, {
            ...shell,
            latestTurn: {
              turnId: TurnId.make(`turn-${messageId}`),
              state: "completed",
              requestedAt: laterIso,
            } as never,
            session: {
              threadId,
              status: "error",
              providerName: "mock",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: "You've hit your usage limit. Resets at 5pm.",
              updatedAt: earlierIso,
            } as never,
          });

          yield* drainSettled;

          // Must NOT pause on the stale usage-limit error; instead it nudges normally.
          const afterNudge = yield* getRelease(releaseId);
          assert.strictEqual(afterNudge.deployStatus, "running");
          assert.isNull(afterNudge.deployPaused ?? null);
          assert.ok(
            afterNudge.deployNudgedAt,
            "should nudge on completed turn with stale lastError",
          );

          // Case 2: Mismatched turn id (prompt turn is newer than shell.latestTurn at the same timestamp).
          const nudgeMsgId = afterNudge.deployPromptMessageId!;
          const sameTs = DateTime.formatIso(yield* DateTime.now);
          yield* sql`
            INSERT INTO projection_turns
              (thread_id, turn_id, pending_message_id, state, requested_at, checkpoint_files_json)
            VALUES (${threadId}, ${`turn-${nudgeMsgId}`}, ${nudgeMsgId}, 'completed', ${sameTs}, '[]')
          `;
          world.shells.set(threadId, {
            ...world.shells.get(threadId)!,
            latestTurn: {
              turnId: TurnId.make("turn-earlier-different-id"),
              state: "completed",
              requestedAt: sameTs,
            } as never,
            session: {
              threadId,
              status: "ready",
              providerName: "mock",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: "You've hit your usage limit. Resets at 5pm.",
              updatedAt: sameTs,
            } as never,
          });
          yield* drainSettled;

          // Stale lastError on a non-error turn with mismatched turn id must never pause; after nudge it fails as no-submit.
          const finished = yield* getRelease(releaseId);
          assert.isNull(finished.deployPaused ?? null);
          assert.strictEqual(finished.deployStatus, "failed");
          assert.include(finished.deployError ?? "", "without submitting");
        }),
      ),
  );

  it.effect(
    "C1d: non-usage errors never pause the deploy: it is resumed once, then fails without a deploy-resolution hold",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const store = yield* VibeStore;

          const { releaseId, threadId, messageId } = yield* launchTestDeploy("v0.4.0");
          yield* settleTurn(world, {
            threadId,
            messageId,
            state: "error",
            lastError: "Deploy script exited with code 1: missing signing certificate",
          });
          yield* drainErrorGrace;

          const resumed = yield* getRelease(releaseId);
          assert.strictEqual(resumed.deployStatus, "running");
          assert.isNull(resumed.deployPaused ?? null);
          assert.ok(resumed.deployPromptMessageId);
          assert.notStrictEqual(resumed.deployPromptMessageId, messageId);
          assert.lengthOf(
            turnStarts(world).filter((turn) => turn.threadId === threadId),
            2,
          );

          yield* settleTurn(world, {
            threadId,
            messageId: resumed.deployPromptMessageId,
            state: "error",
            lastError: "Deploy script exited with code 1: missing signing certificate",
          });
          yield* drainErrorGrace;

          const failed = yield* getRelease(releaseId);
          assert.strictEqual(failed.deployStatus, "failed");
          assert.isNull(failed.deployPaused ?? null);
          assert.ok(failed.deployCompletedAt);
          assert.include(failed.deployError ?? "", "Deploy Agent turn ended with an error.");

          const items = yield* store.listItems(projectId);
          assert.isFalse(
            items.some((item) => item.itemId.startsWith("deploy-resolution-")),
            "only a failed result from the Deploy Agent creates a deploy-resolution hold",
          );
        }),
      ),
  );

  it.effect(
    "other doors: cancelled not-started delivery and paused-failed-session usage limits pause in place instead of failing",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const store = yield* VibeStore;

          const { releaseId, threadId, messageId } = yield* launchTestDeploy("v0.5.0");
          const now = DateTime.formatIso(yield* DateTime.now);

          // Door 1: Durable delivery cancelled because provider exhausted retries on a usage limit.
          yield* sql`
            INSERT INTO thread_work_obligations
              (obligation_id, thread_id, source_turn_id, kind, state, provider_instance_id,
               blocked_reason, created_at, updated_at)
            VALUES (${messageId}, ${threadId}, ${`turn-start:${messageId}`}, 'active-turn-recovery',
              'cancelled', 'mock-provider', 'Gave up after 3 failed attempts: You''ve hit your usage limit.',
              ${now}, ${now})
          `;
          yield* drainSettled;

          const pausedFromNotStarted = yield* getRelease(releaseId);
          assert.strictEqual(pausedFromNotStarted.deployStatus, "running");
          assert.strictEqual(pausedFromNotStarted.deployPaused?.reason, "usage-limit");
          assert.isNull(pausedFromNotStarted.deployCompletedAt);
          assert.isFalse(
            (yield* store.listItems(projectId)).some((item) =>
              item.itemId.startsWith("deploy-resolution-"),
            ),
          );

          // Door 2: Completed turn state + fresh paused-failed session with usage-locked error (generic error branch).
          // First end release 1 so release 2 can take the project's deploy slot.
          const boards = yield* VibeBoards;
          yield* boards.stopPausedDeploy({ projectId, releaseId, mode: "abandon" });
          const scheduler = yield* VibeScheduler;
          yield* scheduler.drain;

          const {
            releaseId: release2Id,
            threadId: thread2Id,
            messageId: message2Id,
          } = yield* launchTestDeploy("v0.5.1");

          const rel2 = yield* getRelease(release2Id);
          const actualThread2 = rel2.deployThreadId ?? thread2Id;
          const actualMsg2 = rel2.deployPromptMessageId ?? message2Id;
          const ts2 = DateTime.formatIso(yield* DateTime.now);
          yield* sql`
            INSERT INTO projection_turns
              (thread_id, turn_id, pending_message_id, state, requested_at, checkpoint_files_json)
            VALUES (${actualThread2}, ${`turn-${actualMsg2}`}, ${actualMsg2}, 'completed', ${ts2}, '[]')
          `;
          const shell2 = world.shells.get(actualThread2)!;
          world.shells.set(actualThread2, {
            ...shell2,
            latestTurn: {
              turnId: TurnId.make(`turn-${actualMsg2}`),
              state: "completed",
              requestedAt: ts2,
            } as never,
            session: {
              threadId: actualThread2,
              status: "error",
              providerName: "mock",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: "Out of usage credits (402 payment required)",
              updatedAt: ts2,
            } as never,
          });
          yield* drainSettled;

          const pausedFromSession = yield* getRelease(release2Id);
          assert.strictEqual(pausedFromSession.deployStatus, "running");
          assert.strictEqual(pausedFromSession.deployPaused?.reason, "usage-limit");
          assert.isNull(pausedFromSession.deployCompletedAt);
        }),
      ),
  );

  it.effect(
    "owner exits: stopPausedDeploy supports abandon and fail modes, guards stale expectedPausedAt, creates no recovery hold, and unblocks queued deploys behind it",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;

          // 1. Abandon mode
          const first = yield* launchTestDeploy("v0.6.0");
          const firstRunning = yield* getRelease(first.releaseId);

          // Queue a second deploy behind it.
          const secondId = VibeReleaseId.make("release-v0.6.1");
          const now = DateTime.formatIso(yield* DateTime.now);
          yield* store.insertRelease({
            ...makeInitialReleaseRecord({
              releaseId: secondId,
              projectId,
              workspaceRoot: world.workspaceRoot,
              baseBranch: "other-branch",
              releaseVersion: "v0.6.1" as VibeReleaseRecord["releaseVersion"],
              status: "shipped",
              autoApproved: false,
              itemIds: [],
              itemTitles: [],
              landedCommits: [],
              createdAt: now,
              shippedAt: now,
            }),
            deployStatus: "queued",
            deployExecution: firstRunning.deployExecution ?? null,
          });

          yield* settleTurn(world, {
            threadId: first.threadId,
            messageId: first.messageId,
            state: "error",
            lastError: "You've hit your usage limit.",
          });
          yield* drainSettled;
          const pausedFirst = yield* getRelease(first.releaseId);
          assert.ok(pausedFirst.deployPaused);

          // Stale expectedPausedAt is refused.
          const staleErr = yield* Effect.flip(
            boards.stopPausedDeploy({
              projectId,
              releaseId: first.releaseId,
              expectedPausedAt: IsoDateTime.make("2020-01-01T00:00:00.000Z"),
              mode: "abandon",
            }),
          );
          assert.strictEqual(staleErr._tag, "VibeInvalidRequestError");

          // Abandoning records abandoned + acknowledged atomically with no recovery hold and unblocks secondId.
          const abandonedEntry = yield* boards.stopPausedDeploy({
            projectId,
            releaseId: first.releaseId,
            expectedPausedAt: pausedFirst.deployPaused.at,
            mode: "abandon",
            note: "Superseded by manual rollout.",
          });
          assert.strictEqual(abandonedEntry.deployStatus, "failed");
          assert.isUndefined(abandonedEntry.deployPaused);
          assert.ok(abandonedEntry.deployAbandonedAt);
          assert.strictEqual(abandonedEntry.deployAbandonNote, "Superseded by manual rollout.");
          assert.ok(abandonedEntry.deployFailureAcknowledgedAt);
          assert.isFalse(
            (yield* store.listItems(projectId)).some((item) =>
              item.itemId.startsWith("deploy-resolution-"),
            ),
          );

          // Next queued deploy starts now that the paused deploy was abandoned.
          yield* scheduler.drain;
          const secondRunning = yield* getRelease(secondId);
          assert.strictEqual(secondRunning.deployStatus, "running");
          assert.ok(secondRunning.deployThreadId && secondRunning.deployPromptMessageId);

          // 2. Mark failed mode on the second deploy after it hits a usage limit.
          yield* settleTurn(world, {
            threadId: secondRunning.deployThreadId,
            messageId: secondRunning.deployPromptMessageId,
            state: "error",
            lastError: "You've hit your usage limit.",
          });
          yield* drainSettled;
          const pausedSecond = yield* getRelease(secondId);
          assert.ok(pausedSecond.deployPaused);

          const failedEntry = yield* boards.stopPausedDeploy({
            projectId,
            releaseId: secondId,
            expectedPausedAt: pausedSecond.deployPaused.at,
            mode: "fail",
            note: "Stopping to retry on a fresh build.",
          });
          assert.strictEqual(failedEntry.deployStatus, "failed");
          assert.isUndefined(failedEntry.deployPaused);
          assert.isUndefined(failedEntry.deployAbandonedAt);
          assert.isNull(failedEntry.deployFailureAcknowledgedAt);
          assert.strictEqual(failedEntry.deployError, "Stopping to retry on a fresh build.");
          assert.isFalse(
            (yield* store.listItems(projectId)).some((item) =>
              item.itemId.startsWith("deploy-resolution-"),
            ),
          );
        }),
      ),
  );

  it.effect(
    "C2 regression: synchronous usage-limit failure after switching the board deploy model stays paused and never auto-dispatches back to the old exhausted thread model",
    () =>
      withDeployRepo(
        (world) =>
          Effect.gen(function* () {
            const boards = yield* VibeBoards;
            const scheduler = yield* VibeScheduler;

            yield* boards.updateBoard({
              projectId,
              deployPrompt: "Run deploy verification.",
            });
            const { releaseId, threadId, messageId } = yield* launchTestDeploy("v0.7.0");

            // Initial turn hits a usage limit on mock-provider.
            yield* settleTurn(world, {
              threadId,
              messageId,
              state: "error",
              lastError: "You've hit your usage limit on mock-provider.",
            });
            yield* drainSettled;
            const paused = yield* getRelease(releaseId);
            assert.strictEqual(paused.deployPaused?.reason, "usage-limit");

            // Owner switches the board deploy model to boardDeployModel, leaving shell.modelSelection on mock-provider,
            // and the synchronous resume dispatch on boardDeployModel fails with a usage-limit error.
            world.failTurnStart = (command) =>
              command.modelSelection?.instanceId === boardDeployModel.instanceId
                ? "You've hit your usage limit on board-deploy-provider."
                : null;

            yield* boards.updateBoard({
              projectId,
              deployModelSelection: boardDeployModel,
            });
            yield* scheduler.drain;

            const repaused = yield* getRelease(releaseId);
            assert.strictEqual(repaused.deployStatus, "running");
            assert.strictEqual(repaused.deployPaused?.reason, "usage-limit");
            assert.isNull(repaused.deployCompletedAt);
            // threadModelSelection stays anchored to shell.modelSelection (mock-provider), while boardModelSelection tracks boardDeployModel.
            assert.deepStrictEqual(repaused.deployPaused?.threadModelSelection, model);
            assert.deepStrictEqual(repaused.deployPaused?.boardModelSelection, boardDeployModel);
            // Headroom suggestions exclude the failed attempted provider (Board Deploy Provider) and include healthy alternatives.
            assert.notInclude(repaused.deployPaused?.message ?? "", "Board Deploy Provider");
            assert.include(
              repaused.deployPaused?.message ?? "",
              "Providers with headroom: Healthy Backup (healthy-backup).",
            );

            // Subsequent scheduler drains MUST NOT auto-switch back to mock-provider or dispatch another turn.
            const startsAfterRepause = turnStarts(world).filter((cmd) => cmd.threadId === threadId);
            const mockStartsBefore = startsAfterRepause.filter(
              (cmd) => cmd.modelSelection?.instanceId === model.instanceId,
            ).length;
            assert.strictEqual(mockStartsBefore, 1);

            yield* TestClock.adjust(Duration.minutes(5));
            yield* scheduler.drain;
            yield* scheduler.drain;

            const startsLater = turnStarts(world).filter((cmd) => cmd.threadId === threadId);
            assert.strictEqual(startsLater.length, startsAfterRepause.length);
            assert.strictEqual(
              startsLater.filter((cmd) => cmd.modelSelection?.instanceId === model.instanceId)
                .length,
              1,
            );
          }),
        Layer.mock(ProviderRegistry)({
          getProviders: Effect.succeed([
            makeProviderWithHeadroom(boardDeployModel.instanceId, "Board Deploy Provider"),
            makeProviderWithHeadroom("healthy-backup", "Healthy Backup"),
          ]),
        }),
      ),
  );

  it.effect(
    "C2 regression: explicit Resume deploy preserves a chat-overridden model instead of reverting to the board default",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const engine = yield* OrchestrationEngineService;

          const { releaseId, threadId, messageId } = yield* launchTestDeploy("v0.7.1");

          // Initial deploy on board default (mock-provider) hits usage limit.
          yield* settleTurn(world, {
            threadId,
            messageId,
            state: "error",
            lastError: "You've hit your usage limit on mock-provider.",
          });
          yield* drainSettled;
          assert.strictEqual((yield* getRelease(releaseId)).deployPaused?.reason, "usage-limit");

          // Owner switches the deploy chat directly to fallbackModel (alt-provider), leaving board default on mock-provider.
          yield* engine.dispatch({
            type: "thread.meta.update",
            commandId: CommandId.make("owner-override-chat-model"),
            threadId,
            modelSelection: fallbackModel,
          });
          yield* scheduler.drain;

          const resumedOnOverride = yield* getRelease(releaseId);
          assert.isUndefined(resumedOnOverride.deployPaused);
          assert.deepStrictEqual(resumedOnOverride.deployExecution?.modelSelection, fallbackModel);
          assert.ok(resumedOnOverride.deployPromptMessageId);

          // Later, the chat-overridden model ALSO hits a usage limit.
          yield* settleTurn(world, {
            threadId,
            messageId: resumedOnOverride.deployPromptMessageId,
            state: "error",
            lastError: "You've hit your usage limit on alt-provider.",
          });
          yield* drainSettled;
          const repaused = yield* getRelease(releaseId);
          assert.strictEqual(repaused.deployPaused?.reason, "usage-limit");
          assert.deepStrictEqual(repaused.deployPaused?.threadModelSelection, fallbackModel);
          assert.deepStrictEqual(repaused.deployPaused?.boardModelSelection, model);

          // Owner clicks Resume deploy once alt-provider recovers -> MUST resume on alt-provider, NOT revert to mock-provider.
          yield* boards.resumePausedDeploy({
            projectId,
            releaseId,
            expectedPausedAt: repaused.deployPaused!.at,
          });
          yield* scheduler.drain;

          const afterExplicitResume = yield* getRelease(releaseId);
          assert.isUndefined(afterExplicitResume.deployPaused);
          assert.deepStrictEqual(
            afterExplicitResume.deployExecution?.modelSelection,
            fallbackModel,
          );
          const deployStarts = turnStarts(world).filter((cmd) => cmd.threadId === threadId);
          const lastStart = deployStarts[deployStarts.length - 1];
          assert.deepStrictEqual(lastStart?.modelSelection, fallbackModel);
          assert.deepStrictEqual(world.shells.get(threadId)?.modelSelection, fallbackModel);
        }),
      ),
  );

  it.effect(
    "other dispatch doors: usage-locked dispatch failures on deploy nudge and shared recovery pause in place instead of failing",
    () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          const store = yield* VibeStore;

          // Door A: Deploy completes without submitting a result, and the reminder nudge dispatch fails with a usage limit.
          const first = yield* launchTestDeploy("v0.8.0");
          world.failTurnStart = (command) =>
            command.commandId.startsWith("vibe-deploy-nudge:")
              ? "You've hit your usage limit while sending reminder."
              : null;

          yield* settleTurn(world, {
            threadId: first.threadId,
            messageId: first.messageId,
            state: "completed",
          });
          yield* drainSettled;

          const pausedOnNudge = yield* getRelease(first.releaseId);
          assert.strictEqual(pausedOnNudge.deployStatus, "running");
          assert.strictEqual(pausedOnNudge.deployPaused?.reason, "usage-limit");
          assert.isNull(pausedOnNudge.deployCompletedAt);
          assert.isNull(pausedOnNudge.deployNudgedAt);
          assert.isFalse(
            (yield* store.listItems(projectId)).some((item) =>
              item.itemId.startsWith("deploy-resolution-"),
            ),
          );

          // End first deploy so second deploy can claim the project slot.
          world.failTurnStart = undefined;
          yield* boards.stopPausedDeploy({
            projectId,
            releaseId: first.releaseId,
            mode: "abandon",
          });
          yield* scheduler.drain;

          // Door B: Deploy settles with missingSharedReply and shared-recovery dispatch fails with a usage limit.
          const second = yield* launchTestDeploy("v0.8.1");
          world.failTurnStart = (command) =>
            command.commandId.startsWith("vibe-deploy-shared-recovery:")
              ? "Out of usage credits (402 payment required)"
              : null;

          yield* settleTurn(world, {
            threadId: second.threadId,
            messageId: second.messageId,
            state: "error",
            lastError: missingSharedReply,
          });
          yield* scheduler.drain;
          yield* TestClock.adjust(Duration.millis(VIBE_RESTART_RESUME_GRACE_MS + 1_000));
          yield* scheduler.drain;

          const pausedOnRecovery = yield* getRelease(second.releaseId);
          assert.strictEqual(pausedOnRecovery.deployStatus, "running");
          assert.strictEqual(pausedOnRecovery.deployPaused?.reason, "usage-limit");
          assert.isNull(pausedOnRecovery.deployCompletedAt);
          assert.isFalse(
            (yield* store.listItems(projectId)).some((item) =>
              item.itemId.startsWith("deploy-resolution-"),
            ),
          );
        }),
      ),
  );
});
