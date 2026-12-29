// @effect-diagnostics nodeBuiltinImport:off - Leaves an unfinished repair in a throwaway worktree.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  isVibeDeployThreadId,
  VibeItemId,
  VibeReleaseId,
  type ThreadId,
  type VibeReleaseHistoryEntry,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { VibeStore } from "../persistence/Services/VibeStore.ts";
import { VibeBoards, vibeDeployAttempt } from "./VibeBoards.ts";
import { VibeScheduler } from "./VibeScheduler.ts";
import {
  type World,
  deployRecoveryFixture,
  getItem,
  launchTestDeploy,
  projectId,
  turnStarts,
} from "./VibeScheduler.test-fixture.ts";

const SOLLA_REASON = "The Deploy Agent stopped before it reported a result.";

const releaseOf = (releaseId: VibeReleaseId) =>
  Effect.gen(function* () {
    return Option.getOrThrow(yield* (yield* VibeStore).getRelease(releaseId));
  });

const deployTurns = (world: World) =>
  turnStarts(world).filter((turn) => isVibeDeployThreadId(turn.threadId));

const historyEntry = (releaseId: VibeReleaseId) =>
  Effect.gen(function* () {
    const page = yield* (yield* VibeBoards).releaseHistory({ projectId });
    const entry = page.releases.find((release) => release.releaseId === releaseId);
    assert.ok(entry);
    return entry;
  });

/** What a client that shows this failure sends. */
const observed = (entry: VibeReleaseHistoryEntry) => ({
  projectId,
  releaseId: entry.releaseId,
  deployCompletedAt: entry.deployCompletedAt,
  deployThreadId: entry.deployThreadId,
});

/** Starts another deploy of a release and waits until its Deploy Agent has the prompt. */
const redeploy = Effect.fn("test.redeploy")(function* (releaseId: VibeReleaseId) {
  yield* TestClock.adjust(1000);
  yield* (yield* VibeBoards).deployRelease({ releaseId });
  yield* (yield* VibeScheduler).drain;
  const release = yield* releaseOf(releaseId);
  assert.strictEqual(release.deployStatus, "running");
  return release;
});

/** Solla itself gives up on a running deploy, as when its Deploy Agent disappears. */
const failBySolla = Effect.fn("test.failBySolla")(function* (releaseId: VibeReleaseId) {
  yield* TestClock.adjust(1000);
  yield* (yield* VibeBoards).failDeploy(yield* releaseOf(releaseId), SOLLA_REASON);
  const failed = yield* releaseOf(releaseId);
  assert.strictEqual(failed.deployStatus, "failed");
  assert.strictEqual(failed.deployFailureSource, "solla");
  return failed;
});

const failedDeploy = Effect.fn("test.failedDeploy")(function* (version: string) {
  yield* TestClock.adjust(1000);
  const { releaseId } = yield* launchTestDeploy(version, [VibeItemId.make("ordinary-work")]);
  return yield* failBySolla(releaseId);
});

const lateSuccess = (release: { readonly deployThreadId: ThreadId | null }, attempt?: string) => {
  assert.ok(release.deployThreadId);
  return {
    threadId: release.deployThreadId,
    status: "succeeded" as const,
    summary: "The new version answers on every host.",
    ...(attempt === undefined ? {} : { attempt }),
  };
};

const recoveryOf = (releaseId: VibeReleaseId) =>
  Effect.gen(function* () {
    const snapshot = yield* (yield* VibeBoards).snapshot(projectId);
    const item = snapshot.items.find((entry) => entry.deployRecovery?.releaseId === releaseId);
    assert.ok(item);
    return item;
  });

/** Asserts that `attempt` is refused with `reason` and leaves the release as it was. */
const refuses = Effect.fn("test.refuses")(function* <A, E extends { readonly message: string }, R>(
  releaseId: VibeReleaseId,
  attempt: Effect.Effect<A, E, R>,
  reason: string,
) {
  const before = yield* releaseOf(releaseId);
  const error = yield* Effect.flip(attempt);
  assert.include(error.message, reason);
  assert.deepStrictEqual(yield* releaseOf(releaseId), before);
});

describe("Marking a failed deploy as deployed", () => {
  it.effect("records the attempt, releases its hold and finishes its running recovery", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const store = yield* VibeStore;
        const failed = yield* failedDeploy("v3.0.0");
        yield* scheduler.drain;
        yield* scheduler.drain;
        const recovery = yield* recoveryOf(failed.releaseId);
        assert.strictEqual(recovery.status, "working");
        assert.isTrue(recovery.mergePriority);
        assert.ok(recovery.worktreePath);
        NodeFS.writeFileSync(NodePath.join(recovery.worktreePath, "repair.txt"), "Half done\n");
        assert.lengthOf(yield* store.listDeployHolds(projectId), 1);
        const shown = yield* historyEntry(failed.releaseId);
        assert.isTrue(shown.canMarkDeployed);
        const turnsBefore = turnStarts(world).length;

        yield* TestClock.adjust(1000);
        const recordedAt = DateTime.formatIso(yield* DateTime.now);
        const recorded = yield* boards.markReleaseDeployed({
          ...observed(shown),
          note: "  Checked the version page. ",
        });
        const correction = {
          failedAt: failed.deployCompletedAt,
          error: failed.deployError,
          recordedAt,
          recordedBy: "owner" as const,
          note: "Checked the version page.",
        };
        assert.strictEqual(recorded.deployStatus, "succeeded");
        assert.deepStrictEqual(recorded.deployCorrection, correction);
        assert.isUndefined(recorded.canMarkDeployed);
        assert.include(correction.error, SOLLA_REASON);

        const saved = yield* releaseOf(failed.releaseId);
        assert.strictEqual(saved.deployStatus, "succeeded");
        assert.isNull(saved.deployError);
        assert.strictEqual(saved.deployStartedAt, failed.deployStartedAt);
        assert.isEmpty(yield* store.listDeployHolds(projectId));
        const finished = yield* getItem(recovery.itemId);
        assert.strictEqual(finished.status, "done");
        assert.isFalse(finished.mergePriority);
        assert.isNull(finished.attention);
        assert.isEmpty(
          (yield* boards.releaseHistory({ projectId, failuresOnly: true })).releases,
          "the failed deploy alert is cleared",
        );
        const notes = yield* store.listItemNotes(recovery.itemId, 50);
        assert.isTrue(
          notes.some((note) =>
            note.text.includes("The owner recorded the failed deploy (v3.0.0) as deployed"),
          ),
        );

        // The same click again, from the page that still showed the failure, changes nothing.
        yield* TestClock.adjust(1000);
        const repeated = yield* boards.markReleaseDeployed(observed(shown));
        assert.deepStrictEqual(repeated.deployCorrection, correction);
        assert.deepStrictEqual(yield* releaseOf(failed.releaseId), saved);
        assert.deepStrictEqual(yield* store.listItemNotes(recovery.itemId, 50), notes);

        yield* scheduler.drain;
        yield* scheduler.drain;
        assert.lengthOf(turnStarts(world), turnsBefore, "no agent started");
        assert.isEmpty(yield* store.listActiveDeploys());
      }),
    ),
  );

  it.effect("records once when two clicks race", () =>
    deployRecoveryFixture(() =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const failed = yield* failedDeploy("v3.0.0");
        const recovery = yield* recoveryOf(failed.releaseId);
        const input = observed(yield* historyEntry(failed.releaseId));
        const [first, second] = yield* Effect.all(
          [boards.markReleaseDeployed(input), boards.markReleaseDeployed(input)],
          { concurrency: "unbounded" },
        );
        assert.deepStrictEqual(first.deployCorrection, second.deployCorrection);
        const notes = yield* (yield* VibeStore).listItemNotes(recovery.itemId, 50);
        assert.lengthOf(
          notes.filter((note) => note.text.includes("recorded the failed deploy")),
          1,
        );
      }),
    ),
  );

  it.effect("can deploy the merge again and keeps the correction with the earlier attempt", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const failed = yield* failedDeploy("v3.0.0");
        yield* boards.markReleaseDeployed(observed(yield* historyEntry(failed.releaseId)));
        const turnsBefore = deployTurns(world).length;
        const running = yield* redeploy(failed.releaseId);
        assert.lengthOf(deployTurns(world), turnsBefore + 1);
        assert.notOk(running.deployCorrection);
        assert.notOk(running.deployFailureSource);
        assert.isUndefined((yield* historyEntry(failed.releaseId)).deployCorrection);
        const { attempts } = yield* boards.deployAttempts({
          projectId,
          releaseId: failed.releaseId,
        });
        assert.lengthOf(attempts, 1);
        assert.strictEqual(attempts[0]?.deployStatus, "succeeded");
        assert.include(attempts[0]?.deployCorrection, {
          failedAt: failed.deployCompletedAt,
          error: failed.deployError,
          recordedBy: "owner",
        });
      }),
    ),
  );

  it.effect("refuses while this merge deploys again, and for the failure before that", () =>
    deployRecoveryFixture(() =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const { releaseId } = yield* failedDeploy("v3.0.0");
        const first = observed(yield* historyEntry(releaseId));
        yield* TestClock.adjust(1000);
        yield* boards.deployRelease({ releaseId });
        yield* refuses(
          releaseId,
          boards.markReleaseDeployed(first),
          "A newer deploy of this merge is queued.",
        );
        yield* (yield* VibeScheduler).drain;
        yield* refuses(
          releaseId,
          boards.markReleaseDeployed(first),
          "A newer deploy of this merge is running.",
        );
        yield* failBySolla(releaseId);
        yield* refuses(
          releaseId,
          boards.markReleaseDeployed(first),
          "This deploy failure is no longer current.",
        );
        // The failure on screen now is the newest one, so it can be recorded.
        const latest = yield* historyEntry(releaseId);
        yield* refuses(
          releaseId,
          boards.markReleaseDeployed({ ...observed(latest), deployThreadId: null }),
          "This deploy failure is no longer current.",
        );
        assert.isTrue(latest.canMarkDeployed);
        yield* boards.markReleaseDeployed(observed(latest));
      }),
    ),
  );

  it.effect("refuses once a newer merge of the target is queued, running or deployed", () =>
    deployRecoveryFixture(() =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const older = yield* failedDeploy("v3.0.0");
        const newer = yield* failedDeploy("v3.0.1");
        const input = observed(yield* historyEntry(older.releaseId));
        yield* TestClock.adjust(1000);
        yield* boards.deployRelease({ releaseId: newer.releaseId });
        assert.isUndefined((yield* historyEntry(older.releaseId)).canMarkDeployed);
        yield* refuses(
          older.releaseId,
          boards.markReleaseDeployed(input),
          "A newer deploy of this target (v3.0.1) is queued.",
        );
        yield* (yield* VibeScheduler).drain;
        yield* refuses(
          older.releaseId,
          boards.markReleaseDeployed(input),
          "A newer deploy of this target (v3.0.1) is running.",
        );
        const running = yield* releaseOf(newer.releaseId);
        yield* boards.submitDeployResult(lateSuccess(running));
        assert.isUndefined((yield* historyEntry(older.releaseId)).canMarkDeployed);
        yield* refuses(
          older.releaseId,
          boards.markReleaseDeployed(input),
          "A newer merge (v3.0.1) has already deployed to this target",
        );
      }),
    ),
  );

  it.effect("refuses an abandoned deploy and one from another project", () =>
    deployRecoveryFixture(() =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const { releaseId } = yield* failedDeploy("v3.0.0");
        const input = observed(yield* historyEntry(releaseId));
        yield* refuses(
          releaseId,
          boards.markReleaseDeployed({ ...input, projectId: "project-other" as never }),
          "does not belong to this project",
        );
        const recovery = yield* recoveryOf(releaseId);
        yield* boards.deleteItem(recovery.itemId, { abandonDeploy: true });
        assert.isUndefined((yield* historyEntry(releaseId)).canMarkDeployed);
        yield* refuses(
          releaseId,
          boards.markReleaseDeployed(input),
          "This deploy was abandoned, so it can't be recorded as deployed.",
        );
      }),
    ),
  );

  it.effect("clears an older failure of the target like a deploy of the newer merge would", () =>
    deployRecoveryFixture(() =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const older = yield* failedDeploy("v3.0.0");
        const newer = yield* failedDeploy("v3.0.1");
        yield* boards.markReleaseDeployed(observed(yield* historyEntry(newer.releaseId)));
        assert.isEmpty(yield* (yield* VibeStore).listDeployHolds(projectId));
        assert.isEmpty((yield* boards.releaseHistory({ projectId, failuresOnly: true })).releases);
        const entry = yield* historyEntry(older.releaseId);
        assert.isTrue(entry.supersededByDeploy);
        assert.isUndefined(entry.canMarkDeployed);
      }),
    ),
  );
});

describe("A late result from the Deploy Agent", () => {
  it.effect("corrects a failure Solla recorded for the same attempt", () =>
    deployRecoveryFixture((world) =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const failed = yield* failedDeploy("v3.0.0");
        const recovery = yield* recoveryOf(failed.releaseId);
        const attempt = vibeDeployAttempt(failed);
        assert.include(deployTurns(world).at(-1)?.message.text, attempt);
        const turnsBefore = turnStarts(world).length;

        yield* refuses(
          failed.releaseId,
          boards.submitDeployResult(lateSuccess(failed)),
          "submit again with `attempt`",
        );
        yield* refuses(
          failed.releaseId,
          boards.submitDeployResult({
            ...lateSuccess(failed, attempt),
            status: "failed",
            error: "It broke later.",
          }),
          "This deploy has already completed.",
        );

        yield* TestClock.adjust(1000);
        yield* boards.submitDeployResult(lateSuccess(failed, attempt));
        const saved = yield* releaseOf(failed.releaseId);
        assert.strictEqual(saved.deployStatus, "succeeded");
        assert.strictEqual(saved.deploySummary, "The new version answers on every host.");
        assert.include(saved.deployCorrection, {
          failedAt: failed.deployCompletedAt,
          error: failed.deployError,
          recordedBy: "deploy-agent",
          note: null,
        });
        assert.strictEqual((yield* getItem(recovery.itemId)).status, "done");
        assert.isEmpty(yield* (yield* VibeStore).listDeployHolds(projectId));

        // The same result again is the success it already recorded.
        yield* boards.submitDeployResult(lateSuccess(failed, attempt));
        assert.deepStrictEqual(yield* releaseOf(failed.releaseId), saved);
        assert.lengthOf(turnStarts(world), turnsBefore, "no agent started");
      }),
    ),
  );

  it.effect("cannot take back a failure the agent or the owner recorded", () =>
    deployRecoveryFixture(() =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const sql = yield* SqlClient.SqlClient;
        const { releaseId, threadId } = yield* launchTestDeploy("v3.0.0");
        yield* boards.submitDeployResult({
          threadId,
          status: "failed",
          summary: "The build broke.",
          failureCategory: "build",
        });
        const failed = yield* releaseOf(releaseId);
        assert.strictEqual(failed.deployFailureSource, "agent");
        yield* refuses(
          releaseId,
          boards.submitDeployResult(lateSuccess(failed, vibeDeployAttempt(failed))),
          "You already reported this deploy as failed",
        );
        // An owner's stop, and a failure from before Solla kept who recorded it.
        for (const deployFailureSource of ["owner", null] as const) {
          yield* sql`UPDATE vibe_releases SET deploy_failure_source = ${deployFailureSource}`;
          yield* refuses(
            releaseId,
            boards.submitDeployResult(lateSuccess(failed, vibeDeployAttempt(failed))),
            "Solla did not mark this deploy failed itself",
          );
        }
        // The owner still can.
        yield* boards.markReleaseDeployed(observed(yield* historyEntry(releaseId)));
      }),
    ),
  );

  it.effect("is refused for an older attempt of the same merge", () =>
    deployRecoveryFixture(() =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const first = yield* failedDeploy("v3.0.0");
        const { releaseId } = first;
        const running = yield* redeploy(releaseId);
        assert.notStrictEqual(vibeDeployAttempt(running), vibeDeployAttempt(first));
        const late = lateSuccess(running, vibeDeployAttempt(first));
        // Nor may it end the attempt that is running now.
        yield* refuses(releaseId, boards.submitDeployResult(late), "names another deploy attempt");
        const second = yield* failBySolla(releaseId);
        yield* refuses(releaseId, boards.submitDeployResult(late), "names another deploy attempt");
        yield* boards.submitDeployResult(lateSuccess(second, vibeDeployAttempt(second)));
        assert.strictEqual((yield* releaseOf(releaseId)).deployStatus, "succeeded");
      }),
    ),
  );

  it.effect("is refused once a newer deploy of the target has started, even after it ended", () =>
    deployRecoveryFixture(() =>
      Effect.gen(function* () {
        const boards = yield* VibeBoards;
        const store = yield* VibeStore;
        const older = yield* failedDeploy("v3.0.0");
        const newer = yield* failedDeploy("v3.0.1");
        // The Deploy chat is shared. Give each its own, so only the newer deploy stands in the way.
        const ownChat = { ...older, deployThreadId: "vibe-deploy:own-chat" as ThreadId };
        yield* store.saveRelease(ownChat);
        const late = boards.submitDeployResult(lateSuccess(ownChat, vibeDeployAttempt(ownChat)));
        const reason = "A newer deploy of this target has started";
        yield* refuses(older.releaseId, late, reason);
        // Its row now describes a queued retry; the attempt that started is only in the archive.
        yield* TestClock.adjust(1000);
        yield* boards.deployRelease({ releaseId: newer.releaseId });
        yield* refuses(older.releaseId, late, reason);
        yield* (yield* VibeScheduler).drain;
        yield* refuses(older.releaseId, late, reason);
      }),
    ),
  );
});
