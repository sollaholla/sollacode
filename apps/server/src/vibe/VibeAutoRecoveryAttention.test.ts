import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  VibeReviewId,
  type ModelSelection,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  type ProviderSession,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { VibeStoreLive } from "../persistence/Layers/VibeStore.ts";
import { VibeStore } from "../persistence/Services/VibeStore.ts";
import * as NodeSqliteClient from "../persistence/NodeSqliteClient.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { VibeBoards, VibeBoardsLive } from "./VibeBoards.ts";
import { VibeScheduler, VibeSchedulerLive } from "./VibeScheduler.ts";
import { makeProcessRegistry } from "./processRegistry.ts";
import { currentSession, type JobProcess } from "./processHost.ts";

const projectId = ProjectId.make("project-auto-recovery");
const model: ModelSelection = {
  instanceId: ProviderInstanceId.make("mock-provider"),
  model: "mock-model",
};

const makeShell = (
  threadId: ThreadId,
  overrides: Partial<OrchestrationThreadShell> = {},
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
    worktreePath: "/Users/me/worktrees/item-1",
    latestTurn: null,
    createdAt: "2026-12-19T00:00:00.000Z" as IsoDateTime,
    updatedAt: "2026-12-19T10:00:00.000Z" as IsoDateTime,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    pendingWork: null,
    session: {
      threadId,
      status: "interrupted",
      providerName: "antigravity",
      runtimeMode: "full-access",
      activeTurnId: null,
      lastError: null,
      updatedAt: "2026-12-19T10:00:00.000Z" as IsoDateTime,
    },
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    ...overrides,
  }) as OrchestrationThreadShell;

const makeTestLayer = (
  shells: Map<string, OrchestrationThreadShell>,
  options?: {
    readonly liveByToken?: Map<string, JobProcess[]>;
    readonly dispatchedCommands?: Array<OrchestrationCommand>;
    readonly providerSessions?: Array<ProviderSession>;
  },
) => {
  const database = NodeSqliteClient.layerMemory();
  const projections = Layer.mock(ProjectionSnapshotQuery)({
    getProjectShellById: (id) =>
      Effect.succeed(
        id === projectId
          ? Option.some({
              id: projectId,
              title: "Recovery Project",
              workspaceRoot: "/Users/me/recovery",
              defaultModelSelection: model,
              scripts: [],
              createdAt: "2026-12-19T00:00:00.000Z",
              updatedAt: "2026-12-19T00:00:00.000Z",
            } satisfies OrchestrationProjectShell)
          : Option.none(),
      ),
    getThreadShellById: (threadId) => Effect.succeed(Option.fromNullishOr(shells.get(threadId))),
    getShellSnapshot: () =>
      Effect.succeed({
        snapshotSequence: 1,
        projects: [],
        threads: [...shells.values()],
        updatedAt: "2026-12-19T10:00:00.000Z",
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
        dispatch: (command: OrchestrationCommand) => {
          options?.dispatchedCommands?.push(command);
          return Effect.succeed({ sequence: 1 });
        },
      };
    }),
  );

  const git = Layer.mock(GitVcsDriver)({
    execute: () => Effect.succeed({ exitCode: 128, stdout: "", stderr: "not a git repo" } as never),
  });

  const storeLayer = options?.liveByToken
    ? Layer.effect(
        VibeStore,
        Effect.gen(function* () {
          const base = yield* VibeStore;
          const sql = yield* SqlClient.SqlClient;
          const liveByToken = options.liveByToken!;
          const processes = makeProcessRegistry(sql, "epoch-recovery", {
            inspect: async (rows) =>
              new Map(rows.map((row) => [row.token, liveByToken.get(row.token) ?? []])),
            stop: async () => {},
          });
          return { ...base, processes };
        }),
      ).pipe(Layer.provide(VibeStoreLive), Layer.provideMerge(database))
    : VibeStoreLive.pipe(Layer.provideMerge(database));

  const hostLayer = Layer.mergeAll(
    projections,
    Layer.mock(ProviderService)({
      listSessions: () => Effect.sync(() => options?.providerSessions ?? []),
    }),
    engine,
    git,
  ).pipe(Layer.provideMerge(storeLayer));

  return VibeSchedulerLive.pipe(Layer.provideMerge(VibeBoardsLive), Layer.provideMerge(hostLayer));
};

describe("Vibe auto-recovery Needs you clearing and notification suppression", () => {
  it.effect(
    "clears stale Needs you (including stalled state) and suppresses overview attentionItems immediately when Shared Mode auto-recovers",
    () => {
      const shells = new Map<string, OrchestrationThreadShell>();
      return Effect.gen(function* () {
        yield* runMigrations();
        const store = yield* VibeStore;
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;

        yield* boards.snapshot(projectId);
        const created = yield* boards.createItem({
          projectId,
          title: "Reserve device resources",
          description: "Recover cleanly in Shared Mode",
        });
        const workerThreadId = ThreadId.make(`vibe-item:${created.itemId}:w1`);
        const interruptedAt = IsoDateTime.make("2026-12-19T10:00:00.000Z");

        const stored = Option.getOrThrow(yield* store.getItem(created.itemId));
        yield* store.saveItem({
          ...stored,
          status: "needs-you",
          workerThreadId,
          promptMessageId: MessageId.make(`vibe:${created.itemId}:1`),
          promptDispatchedAt: IsoDateTime.make("2026-12-19T09:50:00.000Z"),
          workerActivityState: "stalled",
          lastWorkerActivityAt: interruptedAt,
          consecutiveInterruptCount: NonNegativeInt.make(3),
          attention: {
            kind: "stopped",
            message: "The builder was interrupted.",
            at: interruptedAt,
          },
          updatedAt: interruptedAt,
        });

        // While genuinely stopped and not recovering, Needs you and attentionItems stay visible.
        shells.set(workerThreadId, makeShell(workerThreadId));
        const beforeOverview = yield* boards.overview;
        const beforeBoard = beforeOverview.boards.find((b) => b.projectId === projectId)!;
        assert.strictEqual(beforeBoard.counts.needsYou, 1);
        assert.strictEqual(beforeBoard.attentionItems?.length, 1);
        assert.strictEqual(beforeBoard.attentionItems?.[0]?.itemId, created.itemId);

        // Shared Mode auto-recovery begins processing a turn on the worker chat.
        shells.set(
          workerThreadId,
          makeShell(workerThreadId, {
            session: {
              threadId: workerThreadId,
              status: "running",
              providerName: "antigravity",
              runtimeMode: "full-access",
              activeTurnId: TurnId.make("turn-shared-recovery-2"),
              lastError: null,
              updatedAt: IsoDateTime.make("2026-12-19T10:01:00.000Z"),
            },
            latestTurn: {
              turnId: TurnId.make("turn-shared-recovery-2"),
              state: "running",
              requestedAt: IsoDateTime.make("2026-12-19T10:01:00.000Z"),
              startedAt: IsoDateTime.make("2026-12-19T10:01:00.000Z"),
              completedAt: null,
              assistantMessageId: null,
            },
          }),
        );

        // Even before scheduler.drain persists SQLite, overview suppresses stale attentionItems
        // (cancelling/suppressing push and toast notifications) and snapshot shows active working state.
        const recoveringOverview = yield* boards.overview;
        const recoveringBoard = recoveringOverview.boards.find((b) => b.projectId === projectId)!;
        assert.strictEqual(recoveringBoard.counts.needsYou, 0);
        assert.strictEqual(recoveringBoard.counts.working, 1);
        assert.deepStrictEqual(recoveringBoard.attentionItems ?? [], []);

        const recoveringSnapshot = yield* boards.snapshot(projectId);
        const projected = recoveringSnapshot.items.find((i) => i.itemId === created.itemId)!;
        assert.strictEqual(projected.status, "working");
        assert.isNull(projected.attention);
        assert.strictEqual(projected.workerActivityState, "running");
        assert.strictEqual(projected.consecutiveInterruptCount, 0);

        // Scheduler drain persists the transition out of needs-you and resets stalled telemetry.
        yield* scheduler.drain;
        const persisted = Option.getOrThrow(yield* store.getItem(created.itemId));
        assert.strictEqual(persisted.status, "working");
        assert.isNull(persisted.attention);
        assert.strictEqual(persisted.workerActivityState, "running");
        assert.strictEqual(persisted.consecutiveInterruptCount, 0);
      }).pipe(Effect.provide(makeTestLayer(shells)));
    },
  );

  it.effect(
    "preserves genuine Needs you states and notifications for unanswered owner prompts, approvals, usage limits, and unrecovered failures",
    () => {
      const shells = new Map<string, OrchestrationThreadShell>();
      return Effect.gen(function* () {
        yield* runMigrations();
        const store = yield* VibeStore;
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;

        yield* boards.snapshot(projectId);
        const usageItem = yield* boards.createItem({
          projectId,
          title: "Usage limited task",
          description: "",
        });
        const questionItem = yield* boards.createItem({
          projectId,
          title: "Unresolved approval task",
          description: "",
        });
        const failedItem = yield* boards.createItem({
          projectId,
          title: "Unrecovered failure task",
          description: "",
        });

        const at = IsoDateTime.make("2026-12-19T10:05:00.000Z");
        const usageThread = ThreadId.make(`vibe-item:${usageItem.itemId}:w1`);
        const questionThread = ThreadId.make(`vibe-item:${questionItem.itemId}:w1`);
        const failedThread = ThreadId.make(`vibe-item:${failedItem.itemId}:w1`);

        yield* store.saveItem({
          ...Option.getOrThrow(yield* store.getItem(usageItem.itemId)),
          status: "needs-you",
          workerThreadId: usageThread,
          attention: { kind: "usage-limit", message: "Hit quota limit.", at },
          updatedAt: at,
        });
        yield* store.saveItem({
          ...Option.getOrThrow(yield* store.getItem(questionItem.itemId)),
          status: "needs-you",
          workerThreadId: questionThread,
          attention: { kind: "stopped", message: "Waiting for approval.", at },
          updatedAt: at,
        });
        yield* store.saveItem({
          ...Option.getOrThrow(yield* store.getItem(failedItem.itemId)),
          status: "needs-you",
          workerThreadId: failedThread,
          attention: { kind: "turn-failed", message: "Permanent provider error.", at },
          updatedAt: at,
        });

        // Usage-limit item stays paused (even if session reports error/idle).
        shells.set(
          usageThread,
          makeShell(usageThread, {
            session: {
              threadId: usageThread,
              status: "error",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: "Rate limit exceeded (429)",
              updatedAt: at,
            },
          }),
        );
        // Thread with an unresolved approval stays Needs you even if session status looks running.
        shells.set(
          questionThread,
          makeShell(questionThread, {
            hasPendingApprovals: true,
            session: {
              threadId: questionThread,
              status: "running",
              providerName: "antigravity",
              runtimeMode: "full-access",
              activeTurnId: TurnId.make("turn-approval-1"),
              lastError: null,
              updatedAt: at,
            },
          }),
        );
        // Unrecovered failed thread stays Needs you.
        shells.set(
          failedThread,
          makeShell(failedThread, {
            session: {
              threadId: failedThread,
              status: "error",
              providerName: "antigravity",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: "Permanent provider error.",
              updatedAt: at,
            },
          }),
        );

        yield* scheduler.drain;

        const overview = yield* boards.overview;
        const board = overview.boards.find((b) => b.projectId === projectId)!;
        assert.strictEqual(board.counts.needsYou, 3);
        const alertedIds = new Set((board.attentionItems ?? []).map((entry) => entry.itemId));
        assert.isTrue(alertedIds.has(usageItem.itemId));
        assert.isTrue(alertedIds.has(questionItem.itemId));
        assert.isTrue(alertedIds.has(failedItem.itemId));
      }).pipe(Effect.provide(makeTestLayer(shells)));
    },
  );

  it.effect(
    "reconciles with a live multi-part check across a brief disconnect without duplicating work, and recognizes Shared Mode recovery continuations without letting old-turn errors fail the item",
    () => {
      const shells = new Map<string, OrchestrationThreadShell>();
      const liveByToken = new Map<string, JobProcess[]>();
      const dispatchedCommands: Array<OrchestrationCommand> = [];
      return Effect.gen(function* () {
        yield* runMigrations();
        const store = yield* VibeStore;
        const boards = yield* VibeBoards;
        const scheduler = yield* VibeScheduler;
        const sql = yield* SqlClient.SqlClient;

        yield* boards.snapshot(projectId);
        const created = yield* boards.createItem({
          projectId,
          title: "Run multi-part matrix check",
          description: "Preserve in-flight check and worktree on brief disconnect",
        });
        const workerThreadId = ThreadId.make(`vibe-item:${created.itemId}:w1`);
        const promptMessageId = MessageId.make(`vibe:${created.itemId}:1`);
        const worktreePath = "/Users/me/worktrees/matrix-check-1";
        const startedAt = IsoDateTime.make("2026-12-19T10:00:00.000Z");

        yield* store.saveItem({
          ...Option.getOrThrow(yield* store.getItem(created.itemId)),
          status: "working",
          workspaceKind: "worktree",
          worktreePath,
          branch: "vibe/matrix-check",
          baseBranch: "main",
          workerThreadId,
          promptMessageId,
          promptText: "Run full matrix check",
          promptDispatchedAt: startedAt,
          workerActivityState: "running",
          lastWorkerActivityAt: startedAt,
          consecutiveInterruptCount: NonNegativeInt.make(2),
          updatedAt: startedAt,
        });

        // Register a live multi-part check process owned by this worker.
        const processes = store.processes!;
        yield* processes.start(workerThreadId, worktreePath);
        yield* processes.finishLaunch(workerThreadId);
        const token = currentSession(workerThreadId)!;
        assert.isDefined(token);
        liveByToken.set(token, [
          {
            pid: 4242,
            started: "100",
            executable: "/usr/bin/python3",
            group: 4242,
            session: 4242,
          },
        ]);

        // Brief provider disconnect: session reports interrupted while the live check is still running.
        shells.set(
          workerThreadId,
          makeShell(workerThreadId, {
            worktreePath,
            session: {
              threadId: workerThreadId,
              status: "interrupted",
              providerName: "antigravity",
              runtimeMode: "full-access",
              activeTurnId: null,
              lastError: null,
              updatedAt: IsoDateTime.make("2026-12-19T10:02:00.000Z"),
            },
            latestTurn: {
              turnId: TurnId.make("turn-old-1"),
              state: "interrupted",
              requestedAt: startedAt,
              startedAt,
              completedAt: IsoDateTime.make("2026-12-19T10:02:00.000Z"),
              assistantMessageId: null,
            },
          }),
        );

        // Simulate a prior-epoch survivor sweep too (e.g. brief reconnect / host check):
        // live process must NOT trigger a stall into needs-you and recovery guidance must instruct
        // reconciling with live process and lock without duplicating jobs.
        const nextRegistry = makeProcessRegistry(sql, "epoch-after-reconnect", {
          inspect: async (rows) =>
            new Map(rows.map((row) => [row.token, liveByToken.get(row.token) ?? []])),
          stop: async () => {},
        });
        const sweepOutcome = yield* nextRegistry.sweep;
        assert.isFalse(sweepOutcome.stalledAny);
        const recoveryNotice = yield* nextRegistry.recovery(workerThreadId);
        assert.include(
          recoveryNotice?.text ?? "",
          "Reconcile with the live process and existing lock",
        );
        assert.include(recoveryNotice?.text ?? "", "Do not duplicate live jobs");

        // Scheduler sees live tracked process -> stays working, preserves worktree, no duplicate dispatch, no needs-you alert.
        yield* scheduler.drain;
        const stillWorking = Option.getOrThrow(yield* store.getItem(created.itemId));
        assert.strictEqual(stillWorking.status, "working");
        assert.strictEqual(stillWorking.worktreePath, worktreePath);
        assert.isNull(stillWorking.attention);
        assert.strictEqual(
          dispatchedCommands.filter((cmd) => cmd.type === "thread.turn.start").length,
          0,
        );

        // Verify Shared Mode recovery continuation (`active-turn-recovery-delivery:...`) is linked
        // as the continuation of the original Builder prompt even when the first turn errored.
        yield* sql`
          INSERT INTO projection_turns (
            thread_id, turn_id, pending_message_id, state, requested_at, started_at, completed_at, checkpoint_files_json
          ) VALUES
            (${workerThreadId}, 'turn-old-1', ${promptMessageId}, 'error', '2026-12-19T10:00:00.000Z', '2026-12-19T10:00:01.000Z', '2026-12-19T10:02:00.000Z', '[]'),
            (${workerThreadId}, 'turn-recovered-2', ${`active-turn-recovery-delivery:${workerThreadId}:${promptMessageId}`}, 'completed', '2026-12-19T10:03:00.000Z', '2026-12-19T10:03:01.000Z', '2026-12-19T10:05:00.000Z', '[]')
        `;
        const continuation = Option.getOrThrow(
          yield* store.getBuilderContinuation({
            threadId: workerThreadId,
            turnId: TurnId.make("turn-old-1"),
            since: startedAt,
            itemId: created.itemId,
          }),
        );
        assert.strictEqual(continuation.turnId, TurnId.make("turn-recovered-2"));
        assert.strictEqual(continuation.state, "completed");

        // Also verify Reviewer auto-recovery clears stale needs-you back to reviewing.
        const reviewItem = yield* boards.createItem({
          projectId,
          title: "Reviewer auto-recovery item",
          description: "",
        });
        const reviewId = VibeReviewId.make(`rev-${reviewItem.itemId}-1`);
        const reviewerThreadId = ThreadId.make(`vibe-review:${reviewItem.itemId}`);
        const reviewAt = IsoDateTime.make("2026-12-19T10:04:00.000Z");
        yield* store.insertReview({
          reviewId,
          itemId: reviewItem.itemId,
          round: 1,
          targetGrade: "A+",
          reviewerThreadId,
          promptMessageId: MessageId.make(`vibe:review:${reviewId}`),
          promptDispatchedAt: reviewAt,
          promptAttempts: NonNegativeInt.make(1),
          nudgedAt: null,
          status: "paused",
          grades: [],
          summary: "",
          reviewedCommit: null,
          workspaceFingerprint: null,
          createdAt: reviewAt,
          completedAt: reviewAt,
        });
        yield* store.saveItem({
          ...Option.getOrThrow(yield* store.getItem(reviewItem.itemId)),
          status: "needs-you",
          activeReviewId: reviewId,
          workerActivityState: "stalled",
          consecutiveInterruptCount: NonNegativeInt.make(3),
          attention: { kind: "stopped", message: "Review interrupted.", at: reviewAt },
          updatedAt: reviewAt,
        });
        shells.set(
          reviewerThreadId,
          makeShell(reviewerThreadId, {
            session: {
              threadId: reviewerThreadId,
              status: "running",
              providerName: "antigravity",
              runtimeMode: "full-access",
              activeTurnId: TurnId.make("turn-review-recovered"),
              lastError: null,
              updatedAt: IsoDateTime.make("2026-12-19T10:05:00.000Z"),
            },
          }),
        );
        yield* scheduler.drain;
        const restoredReviewItem = Option.getOrThrow(yield* store.getItem(reviewItem.itemId));
        assert.strictEqual(restoredReviewItem.status, "reviewing");
        assert.isNull(restoredReviewItem.attention);
        assert.strictEqual(restoredReviewItem.workerActivityState, "running");
        assert.strictEqual(restoredReviewItem.consecutiveInterruptCount, 0);
        const restoredReview = Option.getOrThrow(yield* store.getReview(reviewId));
        assert.strictEqual(restoredReview.status, "running");
      }).pipe(Effect.provide(makeTestLayer(shells, { liveByToken, dispatchedCommands })));
    },
  );

  it.effect(
    "checks tracked processes before provider sessions so idle warm CLIs and untracked connecting sessions do not falsely clear Needs you",
    () => {
      const shells = new Map<string, OrchestrationThreadShell>();
      const liveByToken = new Map<string, JobProcess[]>();
      const providerSessions: Array<ProviderSession> = [];
      return Effect.gen(function* () {
        yield* runMigrations();
        const store = yield* VibeStore;
        const boards = yield* VibeBoards;

        yield* boards.snapshot(projectId);
        const at = IsoDateTime.make("2026-12-19T10:10:00.000Z");

        // Case 1: Reviewer has a "connecting" provider session but NO tracked processes
        // and no active turn -> must stay Needs you rather than projecting as recovering.
        const connectingItem = yield* boards.createItem({
          projectId,
          title: "Connecting reviewer without tracked process",
          description: "",
        });
        const connectingReviewId = VibeReviewId.make(`rev-${connectingItem.itemId}-1`);
        const connectingReviewerThreadId = ThreadId.make(`vibe-review:${connectingItem.itemId}`);
        yield* store.insertReview({
          reviewId: connectingReviewId,
          itemId: connectingItem.itemId,
          round: 1,
          targetGrade: "A+",
          reviewerThreadId: connectingReviewerThreadId,
          promptMessageId: MessageId.make(`vibe:review:${connectingReviewId}`),
          promptDispatchedAt: at,
          promptAttempts: NonNegativeInt.make(1),
          nudgedAt: null,
          status: "paused",
          grades: [],
          summary: "",
          reviewedCommit: null,
          workspaceFingerprint: null,
          createdAt: at,
          completedAt: at,
        });
        yield* store.saveItem({
          ...Option.getOrThrow(yield* store.getItem(connectingItem.itemId)),
          status: "needs-you",
          activeReviewId: connectingReviewId,
          attention: { kind: "stopped", message: "Review interrupted.", at },
          updatedAt: at,
        });
        shells.set(connectingReviewerThreadId, makeShell(connectingReviewerThreadId));
        providerSessions.push({
          threadId: connectingReviewerThreadId,
          provider: ProviderDriverKind.make("codex"),
          runtimeMode: "full-access",
          status: "connecting",
          createdAt: at,
          updatedAt: at,
        });

        // Case 2: Worker has a live tracked warm CLI process in vibe_process_sessions,
        // but its live provider session reports idle ("ready", no active turn/tasks) ->
        // warm idle CLI must not falsely clear Needs you.
        const warmIdleItem = yield* boards.createItem({
          projectId,
          title: "Idle warm CLI worker",
          description: "",
        });
        const warmWorkerThreadId = ThreadId.make(`vibe-item:${warmIdleItem.itemId}:w1`);
        const worktreePath = "/Users/me/worktrees/warm-idle-1";
        yield* store.saveItem({
          ...Option.getOrThrow(yield* store.getItem(warmIdleItem.itemId)),
          status: "needs-you",
          workerThreadId: warmWorkerThreadId,
          worktreePath,
          attention: { kind: "stopped", message: "Builder stopped.", at },
          updatedAt: at,
        });
        shells.set(warmWorkerThreadId, makeShell(warmWorkerThreadId, { worktreePath }));
        const processes = store.processes!;
        yield* processes.start(warmWorkerThreadId, worktreePath);
        yield* processes.finishLaunch(warmWorkerThreadId);
        const warmToken = currentSession(warmWorkerThreadId)!;
        assert.isDefined(warmToken);
        liveByToken.set(warmToken, [
          {
            pid: 5151,
            started: "100",
            executable: "/usr/local/bin/codex",
            group: 5151,
            session: 5151,
          },
        ]);
        providerSessions.push({
          threadId: warmWorkerThreadId,
          provider: ProviderDriverKind.make("antigravity"),
          runtimeMode: "full-access",
          status: "ready",
          activeBackgroundTaskCount: 0,
          createdAt: at,
          updatedAt: at,
        });

        const snap = yield* boards.snapshot(projectId);
        const connectingProjected = snap.items.find((i) => i.itemId === connectingItem.itemId)!;
        const warmIdleProjected = snap.items.find((i) => i.itemId === warmIdleItem.itemId)!;
        assert.strictEqual(connectingProjected.status, "needs-you");
        assert.isNotNull(connectingProjected.attention);
        assert.strictEqual(warmIdleProjected.status, "needs-you");
        assert.isNotNull(warmIdleProjected.attention);
      }).pipe(Effect.provide(makeTestLayer(shells, { liveByToken, providerSessions })));
    },
  );
});
