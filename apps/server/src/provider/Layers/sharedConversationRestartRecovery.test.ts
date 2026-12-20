// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off - Shared protocol JSON envelope assertions in restart recovery tests.
import {
  EventId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeItemId,
  ThreadId,
  TurnId,
  type ProviderRuntimeEvent,
  type ProviderSendTurnInput,
  type ProviderSession,
} from "@t3tools/contracts";
import { assert, describe, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { makeSharedConversationCheckpointStore } from "../../persistence/Layers/SharedConversationCheckpoints.ts";
import {
  makeSqlitePersistenceLive,
  SqlitePersistenceMemory,
} from "../../persistence/Layers/Sqlite.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import { ProviderAdapterRequestError, type ProviderAdapterError } from "../Errors.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import {
  getSharedRequestContext,
  recordSharedRequestReceipt,
  updateSharedRequestContext,
} from "../sharedConversationRegistry.ts";
import { makeSharedConversation, type SharedConversationOptions } from "./sharedConversation.ts";
import { isSharedHost } from "./sharedConversationProtocol.ts";

type Adapter = ProviderAdapterShape<ProviderAdapterError>;

function makeRestartableHarness(
  instanceId: ProviderInstanceId,
  options?: SharedConversationOptions,
  rejectSend = false,
) {
  return Effect.gen(function* () {
    const provider = ProviderDriverKind.make("codex");
    const nativeEvents = yield* Queue.unbounded<ProviderRuntimeEvent>();
    const sessions = new Map<ThreadId, ProviderSession>();
    let hostId: ThreadId | undefined;
    let hostTurnSeq = 0;
    let activeHostTurnId: TurnId | undefined;
    let eventSeq = 0;

    const sendTurnCalls: Array<ProviderSendTurnInput> = [];

    const native: Adapter = {
      provider,
      capabilities: {
        sessionModelSwitch: "in-session",
        liveSteering: "native",
        messageDeliveryReceipts: false,
      },
      startSession: vi.fn((input) =>
        Effect.sync(() => {
          if (isSharedHost(input.threadId)) {
            hostId = input.threadId;
          }
          const session: ProviderSession = {
            threadId: input.threadId,
            provider,
            providerInstanceId: instanceId,
            status: "ready",
            cwd: input.cwd ?? "/",
            model: input.modelSelection?.model,
            runtimeMode: input.runtimeMode,
            createdAt: "2026-12-19T00:00:00.000Z",
            updatedAt: "2026-12-19T00:00:00.000Z",
          };
          sessions.set(input.threadId, session);
          return session;
        }),
      ),
      sendTurn: vi.fn((input) => {
        sendTurnCalls.push(input);
        if (rejectSend)
          return Effect.fail(
            new ProviderAdapterRequestError({
              provider,
              method: "sendTurn",
              detail: "Lost connection before admission",
            }),
          );
        hostTurnSeq += 1;
        const nextTurnId = TurnId.make(`host-turn-${hostTurnSeq}`);
        const envelope = JSON.parse(input.input ?? "{}") as { readonly type?: string };
        if (envelope.type !== "cancel" && envelope.type !== "statusCheck") {
          activeHostTurnId = nextTurnId;
        }
        return Effect.succeed({
          threadId: input.threadId,
          turnId: nextTurnId,
        });
      }),
      interruptTurn: vi.fn(() => Effect.void),
      respondToRequest: vi.fn(() => Effect.void),
      respondToUserInput: vi.fn(() => Effect.void),
      stopSession: vi.fn((threadId) => {
        sessions.delete(threadId);
        return Effect.void;
      }),
      listSessions: vi.fn(() => Effect.succeed([...sessions.values()])),
      hasSession: vi.fn((threadId) => Effect.succeed(sessions.has(threadId))),
      readThread: vi.fn((threadId) => Effect.succeed({ threadId, turns: [] })),
      rollbackThread: vi.fn((threadId) => Effect.succeed({ threadId, turns: [] })),
      stopAll: vi.fn(() => {
        sessions.clear();
        return Effect.void;
      }),
      streamEvents: Stream.fromQueue(nativeEvents),
    };

    const adapter = yield* makeSharedConversation(
      native,
      instanceId,
      "/",
      Effect.succeed(true),
      undefined,
      options,
    );

    const emitted: Array<ProviderRuntimeEvent> = [];
    yield* adapter.streamEvents.pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          emitted.push(event);
        }),
      ),
      Effect.forkScoped,
    );

    const emitReply = (
      chatId: ThreadId,
      requestId: TurnId,
      type: "working" | "waiting" | "update" | "final",
      text?: string,
    ) =>
      Effect.gen(function* () {
        if (!hostId) throw new Error("No active shared host session");
        eventSeq += 1;
        const line = JSON.stringify({
          chatId,
          requestId,
          type,
          ...(text !== undefined ? { text } : {}),
        });
        yield* Queue.offer(nativeEvents, {
          eventId: EventId.make(`evt-${eventSeq}`),
          provider,
          providerInstanceId: instanceId,
          threadId: hostId,
          turnId: activeHostTurnId ?? TurnId.make(`host-turn-${hostTurnSeq}`),
          itemId: RuntimeItemId.make(`item-${eventSeq}`),
          createdAt: "2026-12-19T00:00:00.000Z",
          type: "content.delta",
          payload: { streamKind: "assistant_text", delta: `${line}\n` },
        } as ProviderRuntimeEvent);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
      });

    return {
      adapter,
      sendTurnCalls,
      emitted,
      emitReply,
    };
  });
}

import { noteVisualProgress } from "../sharedVisualProgress.ts";

describe("SharedConversation SQLite restart checkpoint recovery", () => {
  it.effect("restores a parked request after closing and reopening the database", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const db = path.join(dir, "restart.sqlite");
      const instance = ProviderInstanceId.make("disk-restart");
      const threadId = ThreadId.make("disk-chat");
      const boot = (resume: boolean) =>
        Effect.gen(function* () {
          const checkpointStore = makeSharedConversationCheckpointStore(yield* SqlClient.SqlClient);
          const host = yield* makeRestartableHarness(instance, {
            checkpointStore,
            parkWaitingAfterMs: 0,
            wakeCoalesceMs: 0,
          });
          yield* host.adapter.startSession({ threadId, cwd: dir, runtimeMode: "full-access" });
          const turn = yield* host.adapter.sendTurn({
            threadId,
            input: resume ? "Continue" : "Check the build",
            interactionMode: "default",
          });
          if (!resume) {
            yield* host.emitReply(threadId, turn.turnId, "working");
            yield* host.emitReply(threadId, turn.turnId, "update", "Build is still running");
            noteVisualProgress(threadId, turn.turnId, "displayed", 1, "agent-image:test");
            yield* host.emitReply(threadId, turn.turnId, "waiting");
            yield* TestClock.adjust("30 seconds");
            yield* Effect.yieldNow;
          } else {
            assert.include(host.sendTurnCalls[0]?.input ?? "", "Build is still running");
            const envelope = JSON.parse(host.sendTurnCalls[0]?.input ?? "{}") as {
              activeContext?: { waitSummary?: string; visualProgress?: string };
            };
            assert.include(envelope.activeContext?.visualProgress ?? "", "Inline image delivered");
            assert.include(envelope.activeContext?.waitSummary ?? "", "Build is still running");
          }
          yield* host.adapter.stopAll();
        }).pipe(
          Effect.scoped,
          Effect.provide(
            makeSqlitePersistenceLive(db).pipe(Layer.provideMerge(NodeServices.layer)),
          ),
        );
      yield* boot(false);
      yield* boot(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "persists compact checkpoints across full server restart, reconciles live commands and recorded submissions, and preserves independent resource leases",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        const checkpointStore = makeSharedConversationCheckpointStore(sql);
        const instanceId = ProviderInstanceId.make("inst-restart-1");

        const chatLive = ThreadId.make("vibe-item:live-restart-1:worker");
        const chatSubmitted = ThreadId.make("vibe-item:submitted-restart-1:worker");

        // Seed an independent Vibe resource lease and an unsettled live tracked command for chatLive.
        yield* sql`
          INSERT INTO vibe_resource_leases (
            lease_id, resource_key, resource_name, project_id, item_id, thread_id,
            state, process_token, holder_epoch, process_observed, requested_at, granted_at
          ) VALUES (
            'lease-keep-1', 'xcode-build', 'Xcode Build', 'proj-1', 'item-other', 'thread-other',
            'held', 'proc-other', 'epoch-1', 1, '2026-12-19T10:00:00.000Z', '2026-12-19T10:00:01.000Z'
          )
        `;
        yield* sql`
          INSERT INTO vibe_process_sessions (
            token, epoch, thread_id, item_id, release_id, worktree, started, stopping, retiring, settled
          ) VALUES (
            'proc-live-1', 'epoch-1', ${chatLive}, 'item-live-1', NULL, '/worktree/live', 1700000000000, 0, 0, 0
          )
        `;

        // Boot #1: accumulate steering, progress update, receipt, parked wait summary, and recorded submission.
        let preRestartLiveRequestId: TurnId;
        let preRestartSubmittedRequestId: TurnId;
        {
          const scope1 = yield* Scope.make();
          const boot1 = yield* makeRestartableHarness(instanceId, {
            checkpointStore,
            parkWaitingAfterMs: 0,
            wakeCoalesceMs: 0,
          }).pipe(Effect.provideService(Scope.Scope, scope1));

          yield* boot1.adapter.startSession({
            threadId: chatLive,
            cwd: "/worktree/live",
            runtimeMode: "full-access",
          });
          const liveTurn = yield* boot1.adapter.sendTurn({
            threadId: chatLive,
            input: "Run full build and tests. Never deploy to production.",
            interactionMode: "default",
          });
          preRestartLiveRequestId = liveTurn.turnId;
          yield* boot1.emitReply(chatLive, liveTurn.turnId, "working");
          yield* boot1.adapter.sendTurn({
            threadId: chatLive,
            input: "Keep logs concise and verify narrow layouts too.",
            interactionMode: "default",
          });
          yield* boot1.emitReply(
            chatLive,
            liveTurn.turnId,
            "update",
            "Waiting for long-running integration suite in /worktree/live",
          );
          yield* boot1.emitReply(chatLive, liveTurn.turnId, "waiting");
          // Advance the periodic progress check so the long-waiting request parks naturally.
          yield* TestClock.adjust("30 seconds");
          yield* Effect.yieldNow;
          assert.isTrue(
            recordSharedRequestReceipt(chatLive, liveTurn.turnId, {
              kind: "progress_note",
              toolName: "vibe_report_progress",
              receiptId: "progress-1",
              summary: "Integration tests started",
              recordedAt: 1000,
            }),
          );

          yield* boot1.adapter.startSession({
            threadId: chatSubmitted,
            cwd: "/worktree/submitted",
            runtimeMode: "full-access",
          });
          const subTurn = yield* boot1.adapter.sendTurn({
            threadId: chatSubmitted,
            input: "Submit finished implementation.",
            interactionMode: "default",
          });
          preRestartSubmittedRequestId = subTurn.turnId;
          yield* boot1.emitReply(chatSubmitted, subTurn.turnId, "working");
          assert.isTrue(
            recordSharedRequestReceipt(chatSubmitted, subTurn.turnId, {
              kind: "recorded_submission",
              toolName: "vibe_submit_work",
              receiptId: "submit-work-1",
              summary: "vibe_submit_work recorded",
              recordedAt: 2000,
            }),
          );

          // Simulate full server shutdown & restart.
          yield* boot1.adapter.stopAll();
          yield* Scope.close(scope1, Exit.void);
        }

        // Verify checkpoints survived in SQLite and resource leases were untouched.
        const storedAfterShutdown = yield* checkpointStore.listByInstance(instanceId);
        assert.sameMembers(
          storedAfterShutdown.map((row) => row.chatId),
          [chatLive, chatSubmitted],
        );
        const leasesAfterShutdown = yield* sql<{ readonly leaseId: string }>`
          SELECT lease_id AS "leaseId" FROM vibe_resource_leases
        `;
        assert.deepStrictEqual(
          leasesAfterShutdown.map((row) => row.leaseId),
          ["lease-keep-1"],
        );

        // Lose each first post-restart send before admission. The following
        // boot must still get both checkpoints, including the terminal receipt.
        const failedScope = yield* Scope.make();
        const offline = yield* makeRestartableHarness(instanceId, { checkpointStore }, true).pipe(
          Effect.provideService(Scope.Scope, failedScope),
        );
        for (const threadId of [chatLive, chatSubmitted]) {
          yield* offline.adapter.startSession({
            threadId,
            cwd: "/worktree/retry",
            runtimeMode: "full-access",
          });
          yield* Effect.flip(
            offline.adapter.sendTurn({
              threadId,
              input: "Resume after restart",
              interactionMode: "default",
            }),
          );
        }
        yield* Scope.close(failedScope, Exit.void);
        const retained = yield* checkpointStore.listByInstance(instanceId);
        assert.sameMembers(
          retained.map((row) => row.chatId),
          [chatLive, chatSubmitted],
        );
        assert.strictEqual(offline.sendTurnCalls.length, 2);

        // Boot #3: fresh adapter hydrated solely from SQLite on the same DB.
        const scope2 = yield* Scope.make();
        const boot2 = yield* makeRestartableHarness(instanceId, {
          checkpointStore,
          wakeCoalesceMs: 0,
        }).pipe(Effect.provideService(Scope.Scope, scope2));

        // Parked work was NOT marked complete automatically on restart.
        assert.strictEqual(boot2.emitted.filter((e) => e.type === "turn.completed").length, 0);

        // Reconnect chatLive: must receive prior pendingWork, steering, receipts, waitSummary, and live-command reconcile guidance.
        yield* boot2.adapter.startSession({
          threadId: chatLive,
          cwd: "/worktree/live",
          runtimeMode: "full-access",
        });
        const resumedLiveTurn = yield* boot2.adapter.sendTurn({
          threadId: chatLive,
          input: "Continue after server restart.",
          interactionMode: "default",
        });
        assert.notStrictEqual(resumedLiveTurn.turnId, preRestartLiveRequestId);

        const liveEnvelope = JSON.parse(boot2.sendTurnCalls[0]!.input ?? "{}") as {
          readonly activeContext?: {
            readonly pendingWork?: string;
            readonly latestSteering?: ReadonlyArray<string>;
            readonly waitSummary?: string;
            readonly receipts?: ReadonlyArray<{
              readonly receiptId: string;
              readonly kind: string;
            }>;
            readonly reconcileBeforeRetry?: string;
          };
        };
        assert.isDefined(liveEnvelope.activeContext);
        assert.include(
          liveEnvelope.activeContext?.pendingWork ?? "",
          "Waiting for long-running integration suite",
        );
        assert.include(
          (liveEnvelope.activeContext?.latestSteering ?? []).join(" "),
          "Keep logs concise",
        );
        assert.include(
          liveEnvelope.activeContext?.waitSummary ?? "",
          "Waiting for long-running integration suite",
        );
        assert.deepStrictEqual(
          liveEnvelope.activeContext?.receipts?.map((r) => r.receiptId),
          ["progress-1"],
        );
        assert.include(
          liveEnvelope.activeContext?.reconcileBeforeRetry ?? "",
          "live command is still running",
        );
        assert.include(
          liveEnvelope.activeContext?.reconcileBeforeRetry ?? "",
          "Never repeat external actions",
        );

        // A stale frame referencing the pre-restart requestId must be completely ignored.
        yield* boot2.emitReply(
          chatLive,
          preRestartLiveRequestId,
          "final",
          "Stale pre-restart final",
        );
        assert.strictEqual(boot2.emitted.filter((e) => e.type === "turn.completed").length, 0);

        // Reconnect chatSubmitted: must receive recorded_submission receipt and NOT request blind retry.
        yield* boot2.adapter.startSession({
          threadId: chatSubmitted,
          cwd: "/worktree/submitted",
          runtimeMode: "full-access",
        });
        const resumedSubTurn = yield* boot2.adapter.sendTurn({
          threadId: chatSubmitted,
          input: "Continue after server restart.",
          interactionMode: "default",
        });
        assert.notStrictEqual(resumedSubTurn.turnId, preRestartSubmittedRequestId);
        const subEnvelope = JSON.parse(boot2.sendTurnCalls[1]!.input ?? "{}") as {
          readonly activeContext?: {
            readonly receipts?: ReadonlyArray<{
              readonly receiptId: string;
              readonly kind: string;
            }>;
            readonly reconcileBeforeRetry?: string;
          };
        };
        assert.deepStrictEqual(
          subEnvelope.activeContext?.receipts?.map((r) => `${r.kind}:${r.receiptId}`),
          ["recorded_submission:submit-work-1"],
        );
        assert.isUndefined(subEnvelope.activeContext?.reconcileBeforeRetry);

        // Completing chatSubmitted deletes ONLY its checkpoint from SQLite, keeping chatLive and leases intact.
        yield* boot2.emitReply(chatSubmitted, resumedSubTurn.turnId, "final", "Already submitted.");
        yield* boot2.adapter.stopAll();
        yield* Scope.close(scope2, Exit.void);

        const storedAfterCompletion = yield* checkpointStore.listByInstance(instanceId);
        assert.deepStrictEqual(
          storedAfterCompletion.map((row) => row.chatId),
          [chatLive],
        );
        const leasesAfterCompletion = yield* sql<{ readonly leaseId: string }>`
          SELECT lease_id AS "leaseId" FROM vibe_resource_leases
        `;
        assert.deepStrictEqual(
          leasesAfterCompletion.map((row) => row.leaseId),
          ["lease-keep-1"],
        );
      }).pipe(Effect.provide(SqlitePersistenceMemory)),
  );

  it.effect(
    "rejects stale checkpoint writes and stale expectedSeq updates while cleaning up checkpoints on explicit cancellation",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        const checkpointStore = makeSharedConversationCheckpointStore(sql);
        const instanceId = ProviderInstanceId.make("inst-restart-stale");
        const chatId = ThreadId.make("vibe-item:stale-check-1:worker");

        // Scope closes abruptly without stopAll: incremental checkpoint writes still survive in SQLite.
        let highSeqRecordSeq = 0;
        {
          const scope1 = yield* Scope.make();
          const boot1 = yield* makeRestartableHarness(instanceId, {
            checkpointStore,
            wakeCoalesceMs: 0,
          }).pipe(Effect.provideService(Scope.Scope, scope1));

          yield* boot1.adapter.startSession({
            threadId: chatId,
            cwd: "/worktree/stale",
            runtimeMode: "full-access",
          });
          const turn = yield* boot1.adapter.sendTurn({
            threadId: chatId,
            input: "Initial task intent.",
            interactionMode: "default",
          });
          yield* boot1.emitReply(chatId, turn.turnId, "working");
          yield* boot1.emitReply(chatId, turn.turnId, "update", "Step 1 complete");
          const snap1 = getSharedRequestContext(chatId);
          assert.isDefined(snap1);
          const staleSeq = snap1!.seq;

          yield* boot1.adapter.sendTurn({
            threadId: chatId,
            input: "New steering: run targeted checks only.",
            interactionMode: "default",
          });
          const snap2 = getSharedRequestContext(chatId);
          assert.isDefined(snap2);
          highSeqRecordSeq = snap2!.seq;
          assert.isAbove(highSeqRecordSeq, staleSeq);

          // Stale expectedSeq update must be rejected without mutating newer steering/pendingWork.
          assert.isFalse(
            updateSharedRequestContext(chatId, turn.turnId, {
              expectedSeq: staleSeq,
              pendingWork: "Stale overwritten step",
              timestamp: 5000,
            }),
          );
          assert.strictEqual(getSharedRequestContext(chatId)?.pendingWork, "Step 1 complete");

          // Abrupt scope shutdown (no stopAll) flushes pending checkpoint writes cleanly.
          yield* Scope.close(scope1, Exit.void);
        }

        // Direct stale SQLite upsert with older seq must be rejected without overwriting newer record.
        const persisted = yield* checkpointStore.listByInstance(instanceId);
        assert.strictEqual(persisted.length, 1);
        const currentRow = persisted[0]!;
        assert.strictEqual(currentRow.seq, highSeqRecordSeq);

        const wroteStale = yield* checkpointStore.upsert(instanceId, {
          ...currentRow,
          seq: Math.max(1, highSeqRecordSeq - 1),
          pendingWork: "Stale SQLite overwrite",
          latestSteering: ["Stale steering"],
          updatedAt: currentRow.updatedAt + 10_000,
        });
        assert.isFalse(wroteStale);

        assert.isFalse(
          yield* checkpointStore.upsert(instanceId, {
            ...currentRow,
            pendingWork: "Duplicate sequence",
            updatedAt: currentRow.updatedAt - 1,
          }),
        );
        const afterStaleAttempt = yield* checkpointStore.listByInstance(instanceId);
        assert.strictEqual(afterStaleAttempt[0]?.pendingWork, "Step 1 complete");
        assert.include(
          (afterStaleAttempt[0]?.latestSteering ?? []).join(" "),
          "New steering: run targeted checks only.",
        );

        // Boot #2 hydrates clean state, reconnects, and explicit cancel removes the SQLite checkpoint.
        const scope2 = yield* Scope.make();
        const boot2 = yield* makeRestartableHarness(instanceId, {
          checkpointStore,
          wakeCoalesceMs: 0,
        }).pipe(Effect.provideService(Scope.Scope, scope2));

        yield* boot2.adapter.startSession({
          threadId: chatId,
          cwd: "/worktree/stale",
          runtimeMode: "full-access",
        });
        const resumed = yield* boot2.adapter.sendTurn({
          threadId: chatId,
          input: "Continue task.",
          interactionMode: "default",
        });
        const env = JSON.parse(boot2.sendTurnCalls[0]!.input ?? "{}") as {
          readonly activeContext?: {
            readonly pendingWork?: string;
            readonly reconcileBeforeRetry?: string;
          };
        };
        assert.strictEqual(env.activeContext?.pendingWork, "Step 1 complete");
        assert.include(env.activeContext?.reconcileBeforeRetry ?? "", "reconcile");

        yield* boot2.adapter.interruptTurn(chatId, resumed.turnId);
        yield* boot2.adapter.stopAll();
        yield* Scope.close(scope2, Exit.void);

        const remaining = yield* checkpointStore.listByInstance(instanceId);
        assert.strictEqual(remaining.length, 0);
      }).pipe(Effect.provide(SqlitePersistenceMemory)),
  );
});
