// @effect-diagnostics preferSchemaOverJson:off globalDateInEffect:off - Integration test inspects JSON protocol envelopes sent to mock provider adapter.
import {
  ApprovalRequestId,
  DEFAULT_SHARED_USAGE_BUDGET_CONFIG,
  EventId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type ProviderRuntimeEvent,
  type ProviderSendTurnInput,
  type ProviderSession,
  type SharedUsageBudgetConfig,
} from "@t3tools/contracts";
import { assert, describe, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import type { ProviderAdapterError } from "../Errors.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import { SharedUsageLedger } from "../sharedUsageLedger.ts";
import { makeSharedConversation } from "./sharedConversation.ts";
import { isSharedHost } from "./sharedConversationProtocol.ts";

type Adapter = ProviderAdapterShape<ProviderAdapterError>;

describe("Shared mode usage accounting integration", () => {
  it.effect(
    "reconciles overlapping chats, retries, compactions, and cancellations while active budget alerts never alter models, concurrency, approvals, or running work",
    () =>
      Effect.gen(function* () {
        const provider = ProviderDriverKind.make("codex");
        const instanceId = ProviderInstanceId.make("codex-integration");
        let now = 1_760_000_000_000;
        const budget: SharedUsageBudgetConfig = {
          ...DEFAULT_SHARED_USAGE_BUDGET_CONFIG,
          enabled: true,
          windowMinutes: 60,
          maxWeightedUsage: 100, // deliberately tiny so alerts fire mid-run
          maxModelCalls: 2,
          sustainedBreachesRequired: 2,
          cooldownMinutes: 30,
        };
        const ledger = new SharedUsageLedger({
          getBudgetConfig: () => budget,
          nowMs: () => now,
        });

        const nativeEvents = yield* Queue.unbounded<ProviderRuntimeEvent>();
        const sessions = new Map<ThreadId, ProviderSession>();
        const modelsObserved: Array<string | undefined> = [];
        const approvalResponses: Array<string> = [];
        let hostId: ThreadId | undefined;
        let hostTurnSeq = 0;
        let evtSeq = 0;

        const native: Adapter = {
          provider,
          capabilities: {
            sessionModelSwitch: "in-session",
            liveSteering: "native",
            messageDeliveryReceipts: false,
          },
          startSession: vi.fn((input) =>
            Effect.sync(() => {
              if (isSharedHost(input.threadId)) hostId = input.threadId;
              const session: ProviderSession = {
                threadId: input.threadId,
                provider,
                providerInstanceId: instanceId,
                status: "ready",
                cwd: input.cwd ?? "/",
                model: input.modelSelection?.model,
                runtimeMode: input.runtimeMode,
                createdAt: new Date(now).toISOString(),
                updatedAt: new Date(now).toISOString(),
              };
              sessions.set(input.threadId, session);
              return session;
            }),
          ),
          sendTurn: vi.fn((input: ProviderSendTurnInput) => {
            modelsObserved.push(input.modelSelection?.model);
            const turnId =
              input.liveSteerTarget?.activeTurnId ?? TurnId.make(`int-turn-${++hostTurnSeq}`);
            return Effect.succeed({
              threadId: input.threadId,
              turnId,
            });
          }),
          interruptTurn: vi.fn(() => Effect.void),
          respondToRequest: vi.fn((_threadId, requestId) => {
            approvalResponses.push(requestId);
            return Effect.void;
          }),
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
          compactSessionHistory: vi.fn(() => Effect.succeed(true)),
          streamEvents: Stream.fromQueue(nativeEvents),
        };

        const adapter = yield* makeSharedConversation(
          native,
          instanceId,
          "/",
          Effect.succeed(true),
          undefined,
          { usageLedger: ledger },
        );

        const completedChats: Array<{ readonly chatId: ThreadId; readonly state: string }> = [];
        yield* adapter.streamEvents.pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              if (event.type === "turn.completed") {
                completedChats.push({ chatId: event.threadId, state: event.payload.state });
              }
            }),
          ),
          Effect.forkScoped,
        );

        const flush = Effect.gen(function* () {
          for (let i = 0; i < 8; i += 1) {
            yield* Effect.yieldNow;
          }
        });

        const emit = (
          type: ProviderRuntimeEvent["type"],
          payload: Record<string, unknown>,
          turnNumber = hostTurnSeq,
        ) =>
          Effect.gen(function* () {
            evtSeq += 1;
            now += 100;
            yield* Queue.offer(nativeEvents, {
              eventId: EventId.make(`int-evt-${evtSeq}`),
              provider,
              providerInstanceId: instanceId,
              threadId: hostId!,
              turnId: TurnId.make(`int-turn-${turnNumber}`),
              createdAt: new Date(now).toISOString(),
              type,
              payload,
            } as ProviderRuntimeEvent);
            yield* flush;
          });

        const chatA = ThreadId.make("chat-int-a");
        const chatB = ThreadId.make("chat-int-b");
        const chatC = ThreadId.make("chat-int-c");

        for (const id of [chatA, chatB, chatC]) {
          yield* adapter.startSession({
            threadId: id,
            cwd: `/worktrees/${id}`,
            runtimeMode: "approval-required",
            modelSelection: { instanceId, model: "gpt-5.3-codex" },
          });
        }

        // Launch 3 concurrent chats on the shared host with chosen model.
        const turnA = yield* adapter.sendTurn({
          threadId: chatA,
          input: "Task A secret prompt content that must never be stored in usage ledger",
          modelSelection: { instanceId, model: "gpt-5.3-codex" },
        });
        const turnB = yield* adapter.sendTurn({
          threadId: chatB,
          input: "Task B work item",
          modelSelection: { instanceId, model: "gpt-5.3-codex" },
        });
        const turnC = yield* adapter.sendTurn({
          threadId: chatC,
          input: "Task C to cancel",
          modelSelection: { instanceId, model: "gpt-5.3-codex" },
        });

        // Finish Chat A & trigger host turn completion with usage (leaving B & C pending -> retry!).
        yield* emit("content.delta", {
          streamKind: "assistant_text",
          delta: `${JSON.stringify({ chatId: chatA, requestId: turnA.turnId, type: "final", text: "Done A" })}\n`,
        });
        yield* emit("turn.completed", {
          state: "completed",
          turnUsage: { inputTokens: 300, cachedInputTokens: 100, outputTokens: 80 },
        });

        // Cancel Chat C mid-flight.
        yield* adapter.interruptTurn(chatC, turnC.turnId);
        yield* flush;

        // Approval response still flows unimpeded even though budget alert already fired!
        const approvalId = ApprovalRequestId.make("req-approval-1");
        yield* adapter.respondToRequest(chatB, approvalId, "accept");

        // Trigger compaction once.
        yield* adapter.compactSessionHistory!(chatB);

        // Complete Chat B on the retry turn.
        yield* emit("content.delta", {
          streamKind: "assistant_text",
          delta: `${JSON.stringify({ chatId: chatB, requestId: turnB.turnId, type: "final", text: "Done B" })}\n`,
        });
        yield* emit("turn.completed", {
          state: "completed",
          turnUsage: { inputTokens: 200, cachedInputTokens: 50, outputTokens: 40 },
        });
        yield* flush;

        const snap = ledger.snapshot(now);
        const host = snap.hosts[0]!;

        // Budget alert fired, AND selected models / concurrency / approvals / running work were preserved!
        assert.isTrue(snap.alerts.length >= 1);
        assert.deepStrictEqual(approvalResponses, [approvalId]);
        assert.isTrue(
          modelsObserved
            .filter((m): m is string => m !== undefined)
            .every((m) => m === "gpt-5.3-codex"),
        );
        assert.strictEqual(
          completedChats.filter((c) => c.chatId === chatA && c.state === "completed").length,
          1,
        );
        assert.strictEqual(
          completedChats.filter((c) => c.chatId === chatB && c.state === "completed").length,
          1,
        );
        assert.strictEqual(
          completedChats.filter((c) => c.chatId === chatC && c.state === "interrupted").length,
          1,
        );

        // Ledger exact-once conservation + overhead accounting + payload privacy.
        assert.strictEqual(host.completedTasks, 2);
        assert.strictEqual(host.sharedOverhead.compactions, 1);
        assert.isTrue(host.sharedOverhead.retries >= 1);
        assert.strictEqual(
          host.hostTotal.modelCalls,
          host.attributedTasksTotal.modelCalls +
            host.sharedOverhead.modelCalls +
            host.unattributable.modelCalls,
        );
        assert.strictEqual(
          host.hostTotal.uncachedInputTokens,
          host.attributedTasksTotal.uncachedInputTokens +
            host.sharedOverhead.uncachedInputTokens +
            host.unattributable.uncachedInputTokens,
        );
        assert.isFalse(JSON.stringify(snap).includes("secret prompt content"));
      }),
  );
});
