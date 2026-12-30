// @effect-diagnostics nodeBuiltinImport:off - Replaces a throwaway deploy directory in one test.
import * as NodeFS from "node:fs";
import {
  EventId,
  IsoDateTime,
  MessageId,
  ProviderInstanceId,
  VibeReleaseId,
  type ThreadId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { VibeStore } from "../persistence/Services/VibeStore.ts";
import { missingSharedReply } from "../provider/Errors.ts";
import {
  makeInitialReleaseRecord,
  VIBE_PROMPT_START_STALL_MS,
  VibeBoards,
  vibeDeployAttempt,
} from "./VibeBoards.ts";
import {
  VIBE_MAX_DEPLOY_CRASH_RESUMES,
  VIBE_RESTART_RESUME_GRACE_MS,
  VIBE_TURN_ERROR_GRACE_MS,
  VibeScheduler,
  make as makeScheduler,
} from "./VibeScheduler.ts";
import {
  type World,
  deployRecoveryFixture,
  drainSettled,
  encodeUnknownJson,
  getItem,
  launchTestDeploy,
  model,
  projectId,
  settleTurn,
  startItem,
  turnStarts,
} from "./VibeScheduler.test-fixture.ts";

const CRASH = "prompt_check: the turn was stopped before its prompt was checked";
const CRASH_FAILURE = "Deploy Agent turn ended with an error.";
const LAUNCH_PROMPT = "You are the Deploy Agent for project";
const RESUME_PROMPT = "its last turn ended with a provider error";

type Deploy = Effect.Success<ReturnType<typeof launchTestDeploy>>;

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

const releaseOf = (releaseId: VibeReleaseId) =>
  Effect.gen(function* () {
    return Option.getOrThrow(yield* (yield* VibeStore).getRelease(releaseId));
  });

const promptOf = (deploy: Deploy) =>
  Effect.map(releaseOf(deploy.releaseId), (release) => {
    assert.ok(release.deployPromptMessageId);
    return release.deployPromptMessageId;
  });

const deployTurns = (world: World, deploy: Deploy) =>
  turnStarts(world).filter((turn) => turn.threadId === deploy.threadId);

const afterGrace = (graceMs: number) =>
  Effect.gen(function* () {
    const scheduler = yield* VibeScheduler;
    yield* scheduler.drain;
    yield* TestClock.adjust(Duration.millis(graceMs + 1_000));
    yield* scheduler.drain;
  });

/** Ends the turn of `messageId` (the deploy's current prompt by default) in an error. */
const crashTurn = (
  world: World,
  deploy: Deploy,
  options: { readonly messageId?: MessageId; readonly lastError?: string } = {},
) =>
  Effect.gen(function* () {
    yield* TestClock.adjust("1 second");
    yield* settleTurn(world, {
      threadId: deploy.threadId,
      messageId: options.messageId ?? (yield* promptOf(deploy)),
      state: "error",
      lastError: options.lastError ?? CRASH,
    });
  });

const completeTurn = (world: World, deploy: Deploy) =>
  Effect.gen(function* () {
    yield* TestClock.adjust("1 second");
    yield* settleTurn(world, {
      threadId: deploy.threadId,
      messageId: yield* promptOf(deploy),
      state: "completed",
      lastError: null,
    });
  });

/** The provider reports an error after the last turn already ended, without opening a new turn. */
const failSession = (world: World, threadId: ThreadId) =>
  Effect.gen(function* () {
    yield* TestClock.adjust("1 second");
    const shell = world.shells.get(threadId);
    assert.ok(shell?.session);
    world.shells.set(threadId, {
      ...shell,
      session: { ...shell.session, status: "error", lastError: CRASH, updatedAt: yield* nowIso },
    });
  });

const assertResumed = (world: World, deploy: Deploy, resumes: number, turns: number) =>
  Effect.gen(function* () {
    const release = yield* releaseOf(deploy.releaseId);
    assert.strictEqual(release.deployStatus, "running");
    assert.isNull(release.deployError);
    assert.strictEqual(release.deployThreadId, deploy.threadId);
    assert.strictEqual(release.deployCrashResumes, resumes);
    const sent = deployTurns(world, deploy);
    assert.lengthOf(sent, turns);
    assert.strictEqual(sent.at(-1)?.message.messageId, release.deployPromptMessageId);
    assert.include(sent.at(-1)?.message.text, RESUME_PROMPT);
    yield* assertBoardFree;
  });

const assertBoardFree = Effect.gen(function* () {
  const store = yield* VibeStore;
  assert.isFalse((yield* store.listItems(projectId)).some((item) => item.deployRecovery));
  assert.deepStrictEqual(yield* store.listDeployHolds(projectId), []);
});

/** The running item kept its slot and chat, and nothing was stopped to make room. */
const assertStillWorking = (world: World, item: Effect.Success<ReturnType<typeof startItem>>) =>
  Effect.gen(function* () {
    const current = yield* getItem(item.itemId);
    assert.strictEqual(current.status, "working");
    assert.strictEqual(current.workerThreadId, item.workerThreadId);
    assert.isFalse(world.commands.some(({ type }) => type === "thread.turn.interrupt"));
  });

/** Failed with the red alert, but without a recovery item or a board hold. */
const assertFailedWithoutHold = (deploy: Deploy, reason: string) =>
  Effect.gen(function* () {
    const release = yield* releaseOf(deploy.releaseId);
    assert.strictEqual(release.deployStatus, "failed");
    assert.include(release.deployError, reason);
    assert.isNull(release.deployFailureAcknowledgedAt);
    assert.strictEqual((yield* (yield* VibeBoards).snapshot(projectId)).failedDeployCount, 1);
    yield* assertBoardFree;
  });

/** An older deploy of the same target, waiting in the `newest` queue behind `running`. */
const queueOlderDeploy = (world: World, running: Deploy) =>
  Effect.gen(function* () {
    const store = yield* VibeStore;
    const releaseId = VibeReleaseId.make("release-older");
    const createdAt = IsoDateTime.make("2026-01-01T00:00:00.000Z");
    yield* store.insertRelease({
      ...makeInitialReleaseRecord({
        releaseId,
        projectId,
        workspaceRoot: world.workspaceRoot,
        baseBranch: "main",
        releaseVersion: null,
        status: "shipped",
        autoApproved: false,
        itemIds: [],
        itemTitles: [],
        landedCommits: ["000000000000000000000000000000000000dead"],
        createdAt,
        shippedAt: createdAt,
      }),
      deployStatus: "queued",
      deployExecution: (yield* releaseOf(running.releaseId)).deployExecution ?? null,
    });
    return releaseId;
  });

const recordEvent = (
  threadId: ThreadId,
  version: number,
  type:
    | "thread.turn-start-requested"
    | "thread.turn-interrupt-requested"
    | "thread.session-stop-requested",
  options: {
    readonly messageId?: MessageId;
    readonly turnId?: string;
    readonly actor?: "client" | "server";
  } = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_events
        (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
         command_id, actor_kind, payload_json, metadata_json)
      VALUES (${`event-${version}`}, 'thread', ${threadId}, ${version}, ${type}, ${yield* nowIso},
        ${`command-${version}`}, ${options.actor ?? "client"},
        ${yield* encodeUnknownJson({
          threadId,
          messageId: options.messageId,
          turnId: options.turnId,
        })}, '{}')
    `;
  });

describe("VibeScheduler Deploy Agent crash resume", () => {
  for (const result of ["succeeded", "failed"] as const) {
    it.effect(`resumes a crashed turn once in the same chat, then takes a ${result} result`, () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const boards = yield* VibeBoards;
          const scheduler = yield* VibeScheduler;
          yield* boards.updateBoard({ projectId, deployQueuePolicy: "newest" });
          const working = yield* startItem(world);
          const deploy = yield* launchTestDeploy("v1.0.0");
          const olderId = yield* queueOlderDeploy(world, deploy);

          yield* crashTurn(world, deploy);
          yield* drainSettled;
          assert.lengthOf(deployTurns(world, deploy), 1, "the grace period comes first");
          yield* afterGrace(VIBE_TURN_ERROR_GRACE_MS);
          yield* scheduler.drain;

          yield* assertResumed(world, deploy, 1, 2);
          const resume = deployTurns(world, deploy)[1];
          assert.deepStrictEqual(resume?.modelSelection, model);
          assert.isFalse(resume?.message.text.startsWith(LAUNCH_PROMPT));
          assert.include(resume?.message.text, "Never repeat a push, tag, install");
          yield* assertStillWorking(world, working);
          assert.strictEqual((yield* releaseOf(olderId)).deployStatus, "queued");

          yield* boards.submitDeployResult({
            threadId: deploy.threadId,
            status: result,
            summary: "Checked the release.",
          });
          assert.strictEqual((yield* releaseOf(deploy.releaseId)).deployStatus, result);
          if (result === "succeeded") {
            yield* assertBoardFree;
            return;
          }
          // Only a failure the Deploy Agent reports is a defect in the release.
          const recovery = (yield* boards.snapshot(projectId)).items.find(
            (item) => item.deployRecovery,
          );
          assert.strictEqual(recovery?.mergePriority, true);
          assert.strictEqual((yield* releaseOf(olderId)).deployStatus, "approval-required");
        }),
      ),
    );
  }

  it.effect("resumes a turn another chat started, after the reminder was already used", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const deploy = yield* launchTestDeploy("v1.0.0");
        yield* completeTurn(world, deploy);
        yield* drainSettled;
        const { deployNudgedAt, deployPromptAttempts } = yield* releaseOf(deploy.releaseId);
        assert.ok(deployNudgedAt);
        yield* completeTurn(world, deploy);
        yield* crashTurn(world, deploy, { messageId: MessageId.make("message-from-another-chat") });
        yield* afterGrace(VIBE_TURN_ERROR_GRACE_MS);

        yield* assertResumed(world, deploy, 1, 3);
        const resumed = yield* releaseOf(deploy.releaseId);
        assert.strictEqual(resumed.deployNudgedAt, deployNudgedAt);
        assert.strictEqual(resumed.deployPromptAttempts, deployPromptAttempts);

        // A resume that ends without a result fails the deploy, still without a hold.
        yield* completeTurn(world, deploy);
        yield* drainSettled;
        yield* assertFailedWithoutHold(deploy, "without submitting a deploy result");
      }),
    ),
  );

  it.effect("keeps the model the owner switched the chat to", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const deploy = yield* launchTestDeploy("v1.0.0");
        const switched = { instanceId: ProviderInstanceId.make("other"), model: "other-model" };
        yield* crashTurn(world, deploy);
        world.shells.set(deploy.threadId, {
          ...world.shells.get(deploy.threadId)!,
          modelSelection: switched,
        });
        yield* afterGrace(VIBE_TURN_ERROR_GRACE_MS);
        yield* assertResumed(world, deploy, 1, 2);
        assert.deepStrictEqual(deployTurns(world, deploy)[1]?.modelSelection, switched);
      }),
    ),
  );

  it.effect("does not wait forever on a session that still reads as running after the error", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const deploy = yield* launchTestDeploy("v1.0.0");
        yield* crashTurn(world, deploy);
        const shell = world.shells.get(deploy.threadId);
        assert.ok(shell?.session);
        world.shells.set(deploy.threadId, {
          ...shell,
          session: { ...shell.session, status: "running" },
        });
        yield* afterGrace(VIBE_TURN_ERROR_GRACE_MS);
        yield* assertResumed(world, deploy, 1, 2);
      }),
    ),
  );

  it.effect("fails without a hold when the resume crashes too, and Retry Deploy starts over", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const working = yield* startItem(world);
        const deploy = yield* launchTestDeploy("v1.0.0");
        yield* crashTurn(world, deploy);
        yield* afterGrace(VIBE_TURN_ERROR_GRACE_MS);
        yield* assertResumed(world, deploy, 1, 2);

        yield* crashTurn(world, deploy);
        const restarted = yield* makeScheduler;
        yield* afterGrace(VIBE_TURN_ERROR_GRACE_MS).pipe(
          Effect.provideService(VibeScheduler, restarted),
        );
        yield* assertFailedWithoutHold(deploy, `${CRASH_FAILURE} ${CRASH}`);
        assert.lengthOf(deployTurns(world, deploy), 2);
        yield* assertStillWorking(world, working);

        yield* boards.deployRelease({ releaseId: deploy.releaseId });
        yield* scheduler.drain;
        const retried = yield* releaseOf(deploy.releaseId);
        assert.strictEqual(retried.deployStatus, "running");
        assert.strictEqual(retried.deployCrashResumes, 0);
        assert.isNull(retried.deployCrashResumedAt);
        yield* crashTurn(world, deploy);
        yield* afterGrace(VIBE_TURN_ERROR_GRACE_MS);
        yield* assertResumed(world, deploy, 1, 4);
      }),
    ),
  );

  it.effect("accepts a late success for the attempt after the resume crashed too", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const deploy = yield* launchTestDeploy("v1.0.0");
        const attempt = vibeDeployAttempt(yield* releaseOf(deploy.releaseId));
        yield* crashTurn(world, deploy);
        yield* afterGrace(VIBE_TURN_ERROR_GRACE_MS);
        yield* assertResumed(world, deploy, 1, 2);
        assert.include(deployTurns(world, deploy)[1]?.message.text, `attempt: "${attempt}"`);
        yield* crashTurn(world, deploy);
        yield* afterGrace(VIBE_TURN_ERROR_GRACE_MS);
        yield* assertFailedWithoutHold(deploy, CRASH_FAILURE);

        yield* boards.submitDeployResult({
          threadId: deploy.threadId,
          status: "succeeded",
          summary: "The new version answers.",
          attempt,
        });
        const corrected = yield* releaseOf(deploy.releaseId);
        assert.strictEqual(corrected.deployStatus, "succeeded");
        assert.strictEqual(corrected.deployCorrection?.recordedBy, "deploy-agent");
        assert.strictEqual((yield* boards.snapshot(projectId)).failedDeployCount, 0);
        yield* assertBoardFree;
        assert.lengthOf(deployTurns(world, deploy), 2, "no agent started");
      }),
    ),
  );

  it.effect("lets an older queued deploy start when the resume crashes too", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        yield* (yield* VibeBoards).updateBoard({ projectId, deployQueuePolicy: "newest" });
        const deploy = yield* launchTestDeploy("v1.0.0");
        const olderId = yield* queueOlderDeploy(world, deploy);
        yield* crashTurn(world, deploy);
        yield* afterGrace(VIBE_TURN_ERROR_GRACE_MS);
        assert.strictEqual((yield* releaseOf(olderId)).deployStatus, "queued");
        yield* crashTurn(world, deploy);
        yield* afterGrace(VIBE_TURN_ERROR_GRACE_MS);
        yield* (yield* VibeScheduler).drain;
        assert.strictEqual((yield* releaseOf(deploy.releaseId)).deployStatus, "failed");
        assert.strictEqual((yield* releaseOf(olderId)).deployStatus, "running");
        yield* assertBoardFree;
      }),
    ),
  );

  for (const shape of ["a new turn", "the session after a finished turn"] as const) {
    it.effect(`resumes again after a completed turn, up to the limit, for errors on ${shape}`, () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const deploy = yield* launchTestDeploy("v1.0.0");
          // The turn completes and the next error arrives before the scheduler looks again.
          const completeThenFail = (error: number) =>
            Effect.gen(function* () {
              yield* completeTurn(world, deploy);
              if (shape === "a new turn") {
                yield* crashTurn(world, deploy, { messageId: MessageId.make(`other-${error}`) });
              } else {
                yield* failSession(world, deploy.threadId);
              }
              yield* afterGrace(VIBE_TURN_ERROR_GRACE_MS);
            });
          for (let resume = 1; resume <= VIBE_MAX_DEPLOY_CRASH_RESUMES; resume += 1) {
            yield* completeThenFail(resume);
            yield* assertResumed(world, deploy, resume, resume + 1);
          }
          yield* completeThenFail(VIBE_MAX_DEPLOY_CRASH_RESUMES + 1);
          yield* assertFailedWithoutHold(deploy, CRASH_FAILURE);
          assert.lengthOf(deployTurns(world, deploy), VIBE_MAX_DEPLOY_CRASH_RESUMES + 1);
        }),
      ),
    );
  }

  it.effect("keeps the count when a later reminder replaces the resume prompt", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const deploy = yield* launchTestDeploy("v1.0.0");
        yield* crashTurn(world, deploy);
        yield* afterGrace(VIBE_TURN_ERROR_GRACE_MS);
        const resumePrompt = yield* promptOf(deploy);
        yield* completeTurn(world, deploy);
        yield* drainSettled;
        assert.ok((yield* releaseOf(deploy.releaseId)).deployNudgedAt);
        assert.notStrictEqual(yield* promptOf(deploy), resumePrompt);
        yield* crashTurn(world, deploy);
        yield* afterGrace(VIBE_TURN_ERROR_GRACE_MS);
        yield* assertResumed(world, deploy, 2, 4);
      }),
    ),
  );

  it.effect("does not mistake a resume that crashed before any output for a completed turn", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const deploy = yield* launchTestDeploy("v1.0.0");
        yield* crashTurn(world, deploy);
        yield* afterGrace(VIBE_TURN_ERROR_GRACE_MS);
        const turnId = `turn-${yield* promptOf(deploy)}`;
        yield* completeTurn(world, deploy);
        yield* sql`
          INSERT INTO projection_thread_activities
            (activity_id, thread_id, turn_id, kind, tone, summary, payload_json, created_at)
          VALUES (${EventId.make("crash")}, ${deploy.threadId}, ${turnId}, 'runtime.error', 'error',
            'Runtime error', '{}', ${yield* nowIso})
        `;
        yield* failSession(world, deploy.threadId);
        yield* afterGrace(VIBE_TURN_ERROR_GRACE_MS);
        yield* assertFailedWithoutHold(deploy, CRASH_FAILURE);
        assert.lengthOf(deployTurns(world, deploy), 2);
      }),
    ),
  );

  it.effect("gives a dropped shared reply the same single resume once the reminder is used", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const deploy = yield* launchTestDeploy("v1.0.0");
        yield* completeTurn(world, deploy);
        yield* drainSettled;
        yield* crashTurn(world, deploy, { lastError: missingSharedReply });
        yield* afterGrace(VIBE_RESTART_RESUME_GRACE_MS);
        yield* assertResumed(world, deploy, 1, 3);
        yield* crashTurn(world, deploy, { lastError: missingSharedReply });
        yield* afterGrace(VIBE_RESTART_RESUME_GRACE_MS);
        yield* assertFailedWithoutHold(deploy, CRASH_FAILURE);
        assert.lengthOf(deployTurns(world, deploy), 3);
      }),
    ),
  );

  for (const stop of [
    "thread.turn-interrupt-requested",
    "thread.session-stop-requested",
  ] as const) {
    it.effect(`never resumes a chat a person stopped (${stop})`, () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const deploy = yield* launchTestDeploy("v1.0.0");
          yield* recordEvent(deploy.threadId, 1, "thread.turn-start-requested", {
            messageId: deploy.messageId,
          });
          yield* crashTurn(world, deploy);
          // The stop arrives while Vibe is still waiting out the grace period.
          yield* drainSettled;
          yield* recordEvent(deploy.threadId, 2, stop);
          yield* afterGrace(VIBE_TURN_ERROR_GRACE_MS);
          yield* assertFailedWithoutHold(deploy, "explicitly cancelled");
          assert.lengthOf(deployTurns(world, deploy), 1);
        }),
      ),
    );
  }

  // Solla ends the asking turn itself to show a sign-in, question or approval card, and clears a
  // stale session itself when another chat's message arrives. Both also mark the deploy cancelled.
  for (const own of ["thread.turn-interrupt-requested", "thread.session-stop-requested"] as const) {
    it.effect(`resumes a crash after Solla itself ended an earlier turn (${own})`, () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const store = yield* VibeStore;
          const deploy = yield* launchTestDeploy("v1.0.0");
          yield* recordEvent(deploy.threadId, 1, "thread.turn-start-requested", {
            messageId: deploy.messageId,
          });
          yield* TestClock.adjust("1 second");
          yield* settleTurn(world, {
            threadId: deploy.threadId,
            messageId: deploy.messageId,
            state: "interrupted",
            lastError: null,
          });
          yield* recordEvent(deploy.threadId, 2, own, {
            turnId: `turn-${deploy.messageId}`,
            actor: "server",
          });
          yield* store.recordDeployStopIntent({
            threadId: deploy.threadId,
            intent: "cancelled",
            recordedAt: IsoDateTime.make(yield* nowIso),
          });

          const messageId = MessageId.make("message-after-the-card");
          yield* TestClock.adjust("1 second");
          yield* recordEvent(deploy.threadId, 3, "thread.turn-start-requested", { messageId });
          yield* crashTurn(world, deploy, { messageId });
          yield* afterGrace(VIBE_TURN_ERROR_GRACE_MS);
          yield* assertResumed(world, deploy, 1, 2);
        }),
      ),
    );
  }

  it.effect("never resumes a superseded deploy or one on a paused board", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const store = yield* VibeStore;
        const superseded = yield* launchTestDeploy("v1.0.0");
        yield* crashTurn(world, superseded);
        yield* store.recordDeployStopIntent({
          releaseId: superseded.releaseId,
          intent: "superseded",
          recordedAt: IsoDateTime.make(yield* nowIso),
        });
        yield* afterGrace(VIBE_TURN_ERROR_GRACE_MS);
        assert.isNull((yield* releaseOf(superseded.releaseId)).deployStatus);
        assert.lengthOf(deployTurns(world, superseded), 1);

        const paused = yield* launchTestDeploy("v1.1.0");
        yield* crashTurn(world, paused);
        yield* drainSettled;
        const sent = turnStarts(world).length;
        yield* boards.updateBoard({ projectId, status: "paused" });
        yield* afterGrace(VIBE_TURN_ERROR_GRACE_MS);
        assert.isNull((yield* releaseOf(paused.releaseId)).deployStatus);
        assert.lengthOf(turnStarts(world), sent);
        yield* assertBoardFree;
      }),
    ),
  );

  it.effect("never resumes in a deploy directory that was replaced", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const deploy = yield* launchTestDeploy("v1.0.0");
        yield* crashTurn(world, deploy);
        NodeFS.renameSync(world.workspaceRoot, `${world.workspaceRoot}-moved`);
        NodeFS.cpSync(`${world.workspaceRoot}-moved`, world.workspaceRoot, { recursive: true });
        yield* afterGrace(VIBE_TURN_ERROR_GRACE_MS);
        yield* assertFailedWithoutHold(deploy, "failed verification");
        assert.lengthOf(deployTurns(world, deploy), 1);
      }),
    ),
  );

  for (const door of ["its turn", "sending it"] as const) {
    it.effect(`pauses in place when the resume hits a usage limit on ${door}`, () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const usageLimit = "You've hit your usage limit. Resets at 5pm.";
          const deploy = yield* launchTestDeploy("v1.0.0");
          if (door === "sending it") world.failTurnStart = () => usageLimit;
          yield* crashTurn(world, deploy);
          yield* afterGrace(VIBE_TURN_ERROR_GRACE_MS);
          if (door === "its turn") {
            yield* crashTurn(world, deploy, { lastError: usageLimit });
            yield* drainSettled;
          }
          const release = yield* releaseOf(deploy.releaseId);
          assert.strictEqual(release.deployStatus, "running");
          assert.strictEqual(release.deployPaused?.reason, "usage-limit");
          assert.strictEqual(release.deployCrashResumes, 1);
          yield* assertBoardFree;
        }),
      ),
    );
  }

  for (const door of ["cannot be sent", "never starts"] as const) {
    it.effect(`fails without a hold or a new launch prompt when the resume ${door}`, () =>
      deployRecoveryFixture((world) =>
        Effect.gen(function* () {
          const scheduler = yield* VibeScheduler;
          const deploy = yield* launchTestDeploy("v1.0.0");
          if (door === "cannot be sent") world.failTurnStart = () => "The provider is gone.";
          yield* crashTurn(world, deploy);
          yield* afterGrace(VIBE_TURN_ERROR_GRACE_MS);
          if (door === "never starts") {
            yield* assertResumed(world, deploy, 1, 2);
            yield* TestClock.adjust(Duration.millis(VIBE_PROMPT_START_STALL_MS + 1_000));
            yield* scheduler.drain;
          }
          yield* assertFailedWithoutHold(deploy, "could not be resumed");
          const launches = deployTurns(world, deploy).filter((turn) =>
            turn.message.text.startsWith(LAUNCH_PROMPT),
          );
          assert.lengthOf(launches, 1);
        }),
      ),
    );
  }
});
