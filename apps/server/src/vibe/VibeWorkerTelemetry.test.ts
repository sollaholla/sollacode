import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  VibeItemId,
  type ModelSelection,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SharedContextState } from "../provider/sharedContextState.ts";
import {
  registerSharedHostChat,
  registerSharedHostContext,
  clearSharedHost,
} from "../provider/sharedConversationRegistry.ts";
import { mapSessionRow } from "../orchestration/Layers/projectionSnapshot/rowSchemas.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { VibeStoreLive } from "../persistence/Layers/VibeStore.ts";
import { VibeStore } from "../persistence/Services/VibeStore.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { VibeBoards, VibeBoardsLive } from "./VibeBoards.ts";
import { makeProcessRegistry } from "./processRegistry.ts";
import { currentSession, ownedCommand, type JobProcess } from "./processHost.ts";

const projectId = ProjectId.make("project-telemetry");
const model: ModelSelection = {
  instanceId: ProviderInstanceId.make("mock-provider"),
  model: "mock-model",
};

const makeShell = (
  threadId: ThreadId,
  updatedAt: IsoDateTime,
  sessionStatus: "running" | "ready" | "error",
): OrchestrationThreadShell =>
  ({
    id: threadId,
    projectId,
    title: "Worker",
    isSideChat: false,
    sideChatParentThreadId: null,
    modelSelection: model,
    runtimeMode: "full-access",
    interactionMode: "agent",
    branch: null,
    worktreePath: null,
    latestTurn: null,
    createdAt: "2026-12-18T00:00:00.000Z" as IsoDateTime,
    updatedAt,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    pendingWork: null,
    session: {
      threadId,
      status: sessionStatus,
      providerName: "codex",
      runtimeMode: "full-access",
      activeTurnId: sessionStatus === "running" ? TurnId.make("turn-live-1") : null,
      lastError: null,
      updatedAt,
    },
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
  }) as OrchestrationThreadShell;

const makeTestLayer = (shells: Map<string, OrchestrationThreadShell>) => {
  const database = NodeSqliteClient.layerMemory();
  const projections = Layer.mock(ProjectionSnapshotQuery)({
    getProjectShellById: (id) =>
      Effect.succeed(
        id === projectId
          ? Option.some({
              id: projectId,
              title: "Telemetry Project",
              workspaceRoot: "/Users/me/telemetry",
              defaultModelSelection: model,
              scripts: [],
              createdAt: "2026-12-18T00:00:00.000Z",
              updatedAt: "2026-12-18T00:00:00.000Z",
            } satisfies OrchestrationProjectShell)
          : Option.none(),
      ),
    getThreadShellById: (threadId) => Effect.succeed(Option.fromNullishOr(shells.get(threadId))),
    getShellSnapshot: () =>
      Effect.succeed({
        snapshotSequence: 1,
        projects: [],
        threads: [...shells.values()],
        updatedAt: "2026-12-18T00:00:00.000Z",
      } as never),
    getThreadDetailById: () => Effect.succeed(Option.none()),
  });

  const engine = Layer.effect(
    OrchestrationEngineService,
    Effect.gen(function* () {
      const events = yield* PubSub.unbounded<OrchestrationEvent>();
      return {
        readEvents: () => Stream.empty,
        readThreadEvents: () => Stream.empty,
        latestSequence: Effect.succeed(0),
        streamDomainEvents: Stream.fromPubSub(events),
        dispatch: (_command: OrchestrationCommand) => Effect.succeed({ sequence: 1 }),
      };
    }),
  );

  const git = Layer.mock(GitVcsDriver)({
    execute: () => Effect.succeed({ exitCode: 128, stdout: "", stderr: "not a git repo" } as never),
  });

  const storeLayer = VibeStoreLive.pipe(Layer.provideMerge(database));
  const hostLayer = Layer.mergeAll(
    projections,
    Layer.mock(ProviderService)({ listSessions: () => Effect.succeed([]) }),
    engine,
    git,
  ).pipe(Layer.provideMerge(storeLayer));
  return VibeBoardsLive.pipe(Layer.provideMerge(hostLayer));
};

describe("Vibe worker telemetry and interrupt rollup projection", () => {
  it.effect(
    "projects live thread activity without altering updatedAt, resets interrupts on progress and retry, and reads rolled-up notes via VibeStore",
    () => {
      const shells = new Map<string, OrchestrationThreadShell>();
      return Effect.gen(function* () {
        yield* runMigrations();
        const store = yield* VibeStore;
        const boards = yield* VibeBoards;
        const sql = yield* SqlClient.SqlClient;

        yield* boards.snapshot(projectId);
        const created = yield* boards.createItem({
          projectId,
          title: "Track worker liveness",
          description: "",
        });
        const workerThreadId = ThreadId.make(`vibe-item:${created.itemId}:w1`);
        const initialUpdatedAt = IsoDateTime.make("2026-12-18T10:00:00.000Z");
        const liveSessionAt = IsoDateTime.make("2026-12-18T10:15:00.000Z");
        const stored = Option.getOrThrow(yield* store.getItem(created.itemId));
        yield* store.saveItem({
          ...stored,
          status: "working",
          workerThreadId,
          workerActivityState: "retrying",
          lastWorkerActivityAt: IsoDateTime.make("2026-12-18T10:01:00.000Z"),
          consecutiveInterruptCount: NonNegativeInt.make(2),
          updatedAt: initialUpdatedAt,
        });
        shells.set(workerThreadId, makeShell(workerThreadId, liveSessionAt, "running"));

        // Snapshot projects fresher live session activity and running state while preserving lane updatedAt.
        const snapshotLive = yield* boards.snapshot(projectId);
        const projected = snapshotLive.items.find((entry) => entry.itemId === created.itemId)!;
        assert.strictEqual(projected.workerActivityState, "running");
        assert.strictEqual(projected.lastWorkerActivityAt, liveSessionAt);
        assert.strictEqual(projected.consecutiveInterruptCount, 2);
        assert.strictEqual(projected.updatedAt, initialUpdatedAt);

        const hostId = ThreadId.make("solla-shared:telemetry");
        const turnId = TurnId.make("turn-live-1");
        let at = Date.parse(liveSessionAt) + 60000;
        registerSharedHostChat(hostId, workerThreadId);
        registerSharedHostContext(hostId, new SharedContextState(), () => ({
          turnId,
          state: "working",
          startedAt: Date.parse(liveSessionAt),
          workerActivityAt: at,
        }));
        const row = {
          threadId: workerThreadId,
          status: "error",
          providerName: "codex",
          providerInstanceId: null,
          runtimeMode: "full-access",
          activeTurnId: null,
          lastError: null,
          updatedAt: liveSessionAt,
        } as const;
        try {
          assert.deepStrictEqual(mapSessionRow(row).liveSharedTurn, {
            turnId,
            state: "working",
            startedAt: liveSessionAt,
          });
          assert.isUndefined(
            mapSessionRow({ ...row, activeTurnId: TurnId.make("another") }).liveSharedTurn,
          );
          assert.isUndefined(
            mapSessionRow({ ...row, threadId: ThreadId.make("other") }).liveSharedTurn,
          );
          for (const [offset, expectedOffset] of [
            [60000, 60000],
            [120000, 120000],
            [90000, 120000],
          ] as const) {
            at = Date.parse(liveSessionAt) + offset;
            const snap = yield* boards.snapshot(projectId);
            const expected = DateTime.formatIso(
              DateTime.makeUnsafe(Date.parse(liveSessionAt) + expectedOffset),
            );
            assert.equal(
              snap.items.find((entry) => entry.itemId === created.itemId)?.lastWorkerActivityAt,
              expected,
            );
            const recorded = Option.getOrThrow(yield* store.getItem(created.itemId));
            assert.equal(recorded.lastWorkerActivityAt, expected);
            assert.equal(recorded.consecutiveInterruptCount, 2);
            assert.equal(recorded.updatedAt, initialUpdatedAt);
          }
        } finally {
          clearSharedHost(hostId);
        }
        assert.isUndefined(mapSessionRow(row).liveSharedTurn);

        // Real progress updates lastWorkerActivityAt and resets consecutiveInterruptCount to 0 without overwriting updatedAt.
        yield* boards.reportProgress({
          threadId: workerThreadId,
          text: "Compiled contracts and running tests",
        });
        const afterProgress = Option.getOrThrow(yield* store.getItem(created.itemId));
        assert.strictEqual(afterProgress.workerActivityState, "running");
        assert.strictEqual(afterProgress.consecutiveInterruptCount, 0);
        assert.isNotNull(afterProgress.lastWorkerActivityAt);
        assert.strictEqual(afterProgress.updatedAt, initialUpdatedAt);

        // Roll up consecutive identical interrupts through processRegistry and verify VibeStore note decoding.
        const cwd = "/Users/me/telemetry";
        const host = {
          inspect: async (owners: readonly { readonly token: string }[]) =>
            new Map<string, Array<JobProcess>>(owners.map(({ token }) => [token, []])),
          stop: async () => {},
        };
        const recordInterrupt = Effect.fnUntraced(function* (epoch: string) {
          const startedReg = makeProcessRegistry(sql, `${epoch}-start`, host);
          yield* startedReg.start(workerThreadId, cwd);
          yield* startedReg.finishLaunch(workerThreadId);
          ownedCommand(
            { command: "runner", args: [], shell: false },
            { SOLLA_THREAD_ID: workerThreadId },
          );
          assert.isDefined(currentSession(workerThreadId));
          yield* makeProcessRegistry(sql, `${epoch}-next`, host).sweep;
        });
        yield* recordInterrupt("e1");
        yield* recordInterrupt("e2");
        yield* recordInterrupt("e3");

        const stalled = Option.getOrThrow(yield* store.getItem(created.itemId));
        assert.strictEqual(stalled.status, "needs-you");
        assert.strictEqual(stalled.workerActivityState, "stalled");
        assert.strictEqual(stalled.consecutiveInterruptCount, 3);

        const notes = yield* store.listItemNotes(VibeItemId.make(created.itemId), 20);
        const rollup = notes.find((note) => note.kind === "system" && (note.repeatCount ?? 0) >= 3);
        assert.isDefined(rollup);
        assert.strictEqual(rollup?.repeatCount, 3);
        assert.isDefined(rollup?.firstCreatedAt);
        assert.isDefined(rollup?.lastOccurredAt);
        assert.strictEqual(rollup?.recentTimestamps?.length, 3);

        // Owner Retry clears stalled state and resets consecutiveInterruptCount back to 0.
        const retried = yield* boards.retryItem(created.itemId, "front");
        assert.strictEqual(retried.status, "queued");
        assert.strictEqual(retried.workerActivityState, "queued");
        assert.strictEqual(retried.consecutiveInterruptCount, 0);
        assert.isNotNull(retried.lastWorkerActivityAt);
      }).pipe(Effect.provide(makeTestLayer(shells)));
    },
  );

  it.effect(
    "persists confirmed live progress without clobbering updatedAt and resets consecutive interrupts across live completion, retryReview, and submitReview",
    () => {
      const shells = new Map<string, OrchestrationThreadShell>();
      return Effect.gen(function* () {
        yield* runMigrations();
        const store = yield* VibeStore;
        const boards = yield* VibeBoards;

        yield* boards.snapshot(projectId);
        const created = yield* boards.createItem({
          projectId,
          title: "Live progress and review retry telemetry",
          description: "",
        });
        const workerThreadId = ThreadId.make(`vibe-item:${created.itemId}:w2`);
        const initialUpdatedAt = IsoDateTime.make("2026-12-18T11:00:00.000Z");
        const activeToolAt = IsoDateTime.make("2026-12-18T11:20:00.000Z");
        const stored = Option.getOrThrow(yield* store.getItem(created.itemId));
        yield* store.saveItem({
          ...stored,
          status: "working",
          workerThreadId,
          workerActivityState: "retrying",
          lastWorkerActivityAt: IsoDateTime.make("2026-12-18T11:05:00.000Z"),
          consecutiveInterruptCount: NonNegativeInt.make(2),
          updatedAt: initialUpdatedAt,
        });

        // Running session with confirmed tool activity persists reset to 0 without altering updatedAt.
        shells.set(workerThreadId, {
          ...makeShell(workerThreadId, activeToolAt, "running"),
          latestToolSummary: "Running server tests",
        } as OrchestrationThreadShell);
        const snapConfirmed = yield* boards.snapshot(projectId);
        const projected = snapConfirmed.items.find((entry) => entry.itemId === created.itemId)!;
        assert.strictEqual(projected.workerActivityState, "running");
        assert.strictEqual(projected.lastWorkerActivityAt, activeToolAt);
        assert.strictEqual(projected.consecutiveInterruptCount, 0);
        assert.strictEqual(projected.updatedAt, initialUpdatedAt);

        const persisted = Option.getOrThrow(yield* store.getItem(created.itemId));
        assert.strictEqual(persisted.workerActivityState, "running");
        assert.strictEqual(persisted.lastWorkerActivityAt, activeToolAt);
        assert.strictEqual(persisted.consecutiveInterruptCount, 0);
        assert.strictEqual(persisted.updatedAt, initialUpdatedAt);

        // Retry on a stalled item with review-commit-blocked (retryReview branch -> reviewing) clears stalled and resets count.
        yield* store.saveItem({
          ...persisted,
          status: "needs-you",
          workerActivityState: "stalled",
          consecutiveInterruptCount: NonNegativeInt.make(3),
          submittedAt: IsoDateTime.make("2026-12-18T11:25:00.000Z"),
          submittedSummary: "Handed in work",
          attention: {
            kind: "review-commit-blocked",
            message: "Review commit blocked",
            at: IsoDateTime.make("2026-12-18T11:26:00.000Z"),
          },
        });
        const retriedReview = yield* boards.retryItem(created.itemId, "front");
        assert.strictEqual(retriedReview.status, "reviewing");
        assert.strictEqual(retriedReview.workerActivityState, "running");
        assert.strictEqual(retriedReview.consecutiveInterruptCount, 0);
        assert.isNotNull(retriedReview.lastWorkerActivityAt);

        // Retry on a stalled review-not-submitted item (requeue branch) also clears stalled and resets count.
        const storedAfterReviewRetry = Option.getOrThrow(yield* store.getItem(created.itemId));
        yield* store.saveItem({
          ...storedAfterReviewRetry,
          status: "needs-you",
          workerActivityState: "stalled",
          consecutiveInterruptCount: NonNegativeInt.make(3),
          attention: {
            kind: "review-not-submitted",
            message: "Reviewer stalled",
            at: IsoDateTime.make("2026-12-18T11:27:00.000Z"),
          },
        });
        const requeuedReview = yield* boards.retryItem(created.itemId, "front");
        assert.strictEqual(requeuedReview.status, "queued");
        assert.strictEqual(requeuedReview.workerActivityState, "queued");
        assert.strictEqual(requeuedReview.consecutiveInterruptCount, 0);
        assert.isNotNull(requeuedReview.lastWorkerActivityAt);
      }).pipe(Effect.provide(makeTestLayer(shells)));
    },
  );
});
