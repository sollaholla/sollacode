import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  VibeReleaseId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { VibeStoreLive } from "../persistence/Layers/VibeStore.ts";
import { VibeStore, type VibeReleaseRecord } from "../persistence/Services/VibeStore.ts";
import {
  clearCancelledVibeDeploy,
  makeInitialReleaseRecord,
  parseDeployEstimatedCompletionAt,
  toVibeReleaseHistoryEntry,
} from "./VibeBoards.ts";
import { vibeDeployAgentPrompt } from "./vibePrompts.ts";

const projectId = ProjectId.make("proj-deploy-eta");
const startedAt = IsoDateTime.make("2026-12-19T12:00:00.000Z");
const nowIso = IsoDateTime.make("2026-12-19T12:05:00.000Z");
const nowMs = Date.parse(nowIso);
const startedAtMs = Date.parse(startedAt);

const makeRunningRelease = (
  releaseId: VibeReleaseId,
  deployThreadId: ThreadId,
  overrides?: Partial<VibeReleaseRecord>,
): VibeReleaseRecord => ({
  ...makeInitialReleaseRecord({
    releaseId,
    projectId,
    baseBranch: "main",
    workspaceRoot: "/tmp/workspace",
    releaseVersion: "v1.0.0",
    status: "shipped",
    autoApproved: true,
    itemIds: [],
    itemTitles: ["Ship ETA"],
    landedCommits: ["abcdef1"],
    createdAt: startedAt,
    shippedAt: startedAt,
  }),
  deployStatus: "running",
  deployThreadId,
  deployStartedAt: startedAt,
  deployPromptAttempts: NonNegativeInt.make(1),
  ...overrides,
});

const storeLayer = VibeStoreLive.pipe(Layer.provide(SqlitePersistenceMemory));

describe("parseDeployEstimatedCompletionAt", () => {
  it("accepts valid ISO-8601 UTC and timezone-offset timestamps and normalizes to UTC", () => {
    const utc = parseDeployEstimatedCompletionAt("2026-12-19T12:20:00Z", { nowMs, startedAtMs });
    assert.strictEqual(utc.ok, true);
    if (utc.ok) {
      assert.strictEqual(utc.iso, "2026-12-19T12:20:00.000Z");
    }

    const offset = parseDeployEstimatedCompletionAt("2026-12-19T07:30:00-05:00", {
      nowMs,
      startedAtMs,
    });
    assert.strictEqual(offset.ok, true);
    if (offset.ok) {
      assert.strictEqual(offset.iso, "2026-12-19T12:30:00.000Z");
    }
  });

  it("rejects malformed, naive, impossible-date, past, pre-start, and far-future timestamps", () => {
    const badInputs = [
      "",
      "not-a-date",
      "2026-12-19",
      "2026-12-19T12:20:00", // missing timezone offset
      "2026-02-30T12:20:00Z", // invalid calendar date
      "2026-12-19T12:20:00+25:00", // invalid offset
      "2026-12-19T11:59:00Z", // before start
      "2026-12-19T12:00:00Z", // equal to start
      "2026-12-19T12:05:00Z", // equal to now (not in the future)
      "2026-12-19T12:04:00Z", // in the past
      "2026-12-30T12:05:00Z", // > 7 days ahead
    ];
    for (const candidate of badInputs) {
      const parsed = parseDeployEstimatedCompletionAt(candidate, { nowMs, startedAtMs });
      assert.strictEqual(parsed.ok, false, `Expected rejection for ${JSON.stringify(candidate)}`);
    }
  });
});

describe("VibeStore active deployment ETA lifecycle", () => {
  it.effect(
    "scopes ETA updates to the active deploy attempt, supports revision, rejects stale attempts, and clears on completion, failure, cancellation, and retry",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(nowMs);
        const store = yield* VibeStore;
        const releaseId = VibeReleaseId.make("rel-eta-1");
        const attempt1Thread = ThreadId.make("vibe-deploy:rel-eta-1:attempt1");
        const attempt2Thread = ThreadId.make("vibe-deploy:rel-eta-1:attempt2");

        // 1. Insert running release without an ETA -> valid & absent.
        yield* store.insertRelease(makeRunningRelease(releaseId, attempt1Thread));
        const initial = Option.getOrThrow(yield* store.getRelease(releaseId));
        assert.isUndefined(initial.deployEstimatedCompletionAt);
        assert.isUndefined(toVibeReleaseHistoryEntry(initial).deployEstimatedCompletionAt);

        // 2. Active deploy attempt sets initial ETA.
        const eta1 = IsoDateTime.make("2026-12-19T12:20:00.000Z");
        const set1 = yield* store.updateDeployEtaAtomic({
          projectId,
          releaseId,
          deployThreadId: attempt1Thread,
          estimatedCompletionAt: eta1,
          updatedAt: nowIso,
        });
        assert.strictEqual(set1.outcome, "applied");
        assert.strictEqual(set1.current?.deployEstimatedCompletionAt, eta1);
        assert.strictEqual(set1.current?.deployEtaUpdatedAt, nowIso);
        assert.strictEqual(
          toVibeReleaseHistoryEntry(set1.current!).deployEstimatedCompletionAt,
          eta1,
        );

        // 3. Active deploy attempt revises ETA.
        const eta2 = IsoDateTime.make("2026-12-19T12:30:00.000Z");
        const reviseAt = IsoDateTime.make("2026-12-19T12:08:00.000Z");
        const set2 = yield* store.updateDeployEtaAtomic({
          projectId,
          releaseId,
          deployThreadId: attempt1Thread,
          estimatedCompletionAt: eta2,
          updatedAt: reviseAt,
        });
        assert.strictEqual(set2.outcome, "applied");
        assert.strictEqual(set2.current?.deployEstimatedCompletionAt, eta2);
        assert.strictEqual(set2.current?.deployEtaUpdatedAt, reviseAt);

        // 4. Another deploy thread cannot mutate attempt 1's ETA.
        const wrongThread = yield* store.updateDeployEtaAtomic({
          projectId,
          releaseId,
          deployThreadId: attempt2Thread,
          estimatedCompletionAt: IsoDateTime.make("2026-12-19T12:45:00.000Z"),
          updatedAt: reviseAt,
        });
        assert.strictEqual(wrongThread.outcome, "stale-or-inactive");
        assert.strictEqual(wrongThread.current?.deployEstimatedCompletionAt, eta2);

        // 5. Completion clears the ETA and blocks stale updates afterward.
        const failed = yield* store.completeDeployAtomic({
          projectId,
          releaseId,
          deployThreadId: attempt1Thread,
          expectedStatus: "running",
          nextStatus: "failed",
          summary: "Build failed",
          error: "Compilation failed",
          completedAt: IsoDateTime.make("2026-12-19T12:10:00.000Z"),
        });
        assert.strictEqual(failed.outcome, "applied");
        assert.isUndefined(failed.current?.deployEstimatedCompletionAt);
        assert.isUndefined(failed.current?.deployEtaUpdatedAt);

        const afterFail = yield* store.updateDeployEtaAtomic({
          projectId,
          releaseId,
          deployThreadId: attempt1Thread,
          estimatedCompletionAt: IsoDateTime.make("2026-12-19T12:40:00.000Z"),
          updatedAt: IsoDateTime.make("2026-12-19T12:11:00.000Z"),
        });
        assert.strictEqual(afterFail.outcome, "stale-or-inactive");

        // 6. Retry queues cleanly with cleared ETA, then attempt 2 sets its own ETA; attempt 1 stays rejected.
        const queuedRetry = yield* store.queueDeploy({
          ...failed.current!,
          deployStatus: "queued",
          deployThreadId: null,
          deployStartedAt: null,
          deployCompletedAt: null,
          deploySummary: null,
          deployError: null,
          deployEstimatedCompletionAt: null,
          deployEtaUpdatedAt: null,
        });
        assert.isNull(queuedRetry.deployEstimatedCompletionAt);
        const reloadedQueued = Option.getOrThrow(yield* store.getRelease(releaseId));
        assert.isUndefined(reloadedQueued.deployEstimatedCompletionAt);

        const whileQueued = yield* store.updateDeployEtaAtomic({
          projectId,
          releaseId,
          deployThreadId: attempt2Thread,
          estimatedCompletionAt: IsoDateTime.make("2026-12-19T12:40:00.000Z"),
          updatedAt: IsoDateTime.make("2026-12-19T12:12:00.000Z"),
        });
        assert.strictEqual(whileQueued.outcome, "stale-or-inactive");

        // Start attempt 2 and verify old attempt 1 still cannot write.
        yield* store.saveRelease({
          ...queuedRetry,
          deployStatus: "running",
          deployThreadId: attempt2Thread,
          deployStartedAt: IsoDateTime.make("2026-12-19T12:12:00.000Z"),
          deployEstimatedCompletionAt: null,
          deployEtaUpdatedAt: null,
        });
        const staleAttempt1 = yield* store.updateDeployEtaAtomic({
          projectId,
          releaseId,
          deployThreadId: attempt1Thread,
          estimatedCompletionAt: IsoDateTime.make("2026-12-19T12:40:00.000Z"),
          updatedAt: IsoDateTime.make("2026-12-19T12:13:00.000Z"),
        });
        assert.strictEqual(staleAttempt1.outcome, "stale-or-inactive");

        const attempt2Eta = IsoDateTime.make("2026-12-19T12:32:00.000Z");
        const setAttempt2 = yield* store.updateDeployEtaAtomic({
          projectId,
          releaseId,
          deployThreadId: attempt2Thread,
          estimatedCompletionAt: attempt2Eta,
          updatedAt: IsoDateTime.make("2026-12-19T12:13:00.000Z"),
        });
        assert.strictEqual(setAttempt2.outcome, "applied");
        assert.strictEqual(setAttempt2.current?.deployEstimatedCompletionAt, attempt2Eta);

        // 7. Succeeded completion clears ETA.
        const succeeded = yield* store.completeDeployAtomic({
          projectId,
          releaseId,
          deployThreadId: attempt2Thread,
          expectedStatus: "running",
          nextStatus: "succeeded",
          summary: "Deployed cleanly",
          error: null,
          completedAt: IsoDateTime.make("2026-12-19T12:25:00.000Z"),
        });
        assert.strictEqual(succeeded.outcome, "applied");
        assert.isUndefined(succeeded.current?.deployEstimatedCompletionAt);

        // 8. Cancellation clears ETA too.
        const releaseId2 = VibeReleaseId.make("rel-eta-cancel");
        const cancelThread = ThreadId.make("vibe-deploy:rel-eta-cancel:a1");
        yield* store.insertRelease(makeRunningRelease(releaseId2, cancelThread));
        yield* store.updateDeployEtaAtomic({
          projectId,
          releaseId: releaseId2,
          deployThreadId: cancelThread,
          estimatedCompletionAt: IsoDateTime.make("2026-12-19T12:50:00.000Z"),
          updatedAt: nowIso,
        });
        const runningCancel = Option.getOrThrow(yield* store.getRelease(releaseId2));
        const cancelledRecord = clearCancelledVibeDeploy(runningCancel, "cancelled", nowIso);
        assert.isNull(cancelledRecord.deployEstimatedCompletionAt);
        yield* store.saveRelease(cancelledRecord);
        const reloadedCancelled = Option.getOrThrow(yield* store.getRelease(releaseId2));
        assert.isUndefined(reloadedCancelled.deployEstimatedCompletionAt);
        assert.isUndefined(
          toVibeReleaseHistoryEntry(reloadedCancelled).deployEstimatedCompletionAt,
        );
      }).pipe(Effect.provide(storeLayer)),
  );
});

describe("vibeDeployAgentPrompt optional ETA guidance", () => {
  it("recommends optional vibe_report_deploy_eta while keeping ETA optional", () => {
    const prompt = vibeDeployAgentPrompt({
      projectTitle: "Demo",
      workspaceRoot: "/tmp/demo",
      releaseId: VibeReleaseId.make("rel-1"),
      releaseVersion: "v1.2.3",
      targetBranch: "main",
      landedCommits: ["1234567"],
      itemTitles: ["Feature A"],
      workflowFiles: [],
      customPrompt: "Deploy to staging",
    });
    assert.include(prompt, "vibe_report_deploy_eta");
    assert.include(prompt, "estimatedCompletionAt");
    assert.include(prompt, "works normally without one");
  });
});
