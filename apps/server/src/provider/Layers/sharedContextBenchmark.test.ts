// @effect-diagnostics preferSchemaOverJson:off globalConsoleInEffect:off globalDateInEffect:off - Long-session replay benchmark comparing legacy full-protocol envelopes against compact shared context.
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
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import type { ProviderAdapterError } from "../Errors.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import { recordSharedRequestReceipt } from "../sharedConversationRegistry.ts";
import { makeSharedConversation } from "./sharedConversation.ts";
import { isSharedHost } from "./sharedConversationProtocol.ts";

type Adapter = ProviderAdapterShape<ProviderAdapterError>;

interface ReplayMetrics {
  readonly mode: "baseline-full-protocol" | "compact-shared-context";
  readonly modelCalls: number;
  readonly totalInputChars: number;
  readonly avgInputCharsPerCall: number;
  readonly completedChats: number;
  readonly totalChats: number;
  readonly completionAccuracyPct: number;
  readonly completedContextLeaksInRecovery: number;
  readonly replayedRecordedSubmissions: number;
  readonly elapsedMs: number;
}

function replayLongSharedSession(legacyFullProtocol: boolean) {
  return Effect.gen(function* () {
    const startedMs = Date.now();
    const provider = ProviderDriverKind.make("codex");
    const instanceId = ProviderInstanceId.make(
      legacyFullProtocol ? "inst-bench-baseline" : "inst-bench-compact",
    );
    const nativeEvents = yield* Queue.unbounded<ProviderRuntimeEvent>();
    const sessions = new Map<ThreadId, ProviderSession>();
    let hostId: ThreadId | undefined;
    let hostTurnSeq = 0;
    let eventSeq = 0;
    let policyEpoch = "v1";

    const sentInputs: Array<string> = [];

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
            createdAt: "2026-12-19T00:00:00.000Z",
            updatedAt: "2026-12-19T00:00:00.000Z",
          };
          sessions.set(input.threadId, session);
          return session;
        }),
      ),
      sendTurn: vi.fn((input: ProviderSendTurnInput) => {
        sentInputs.push(input.input ?? "");
        hostTurnSeq += 1;
        return Effect.succeed({
          threadId: input.threadId,
          turnId: TurnId.make(`bench-host-turn-${hostTurnSeq}`),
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
      compactSessionHistory: vi.fn(() => Effect.succeed(true)),
      streamEvents: Stream.fromQueue(nativeEvents),
    };

    const adapter = yield* makeSharedConversation(
      native,
      instanceId,
      "/",
      Effect.succeed(true),
      undefined,
      {
        legacyFullProtocol,
        policyDigest: () => policyEpoch,
      },
    );

    const completedSet = new Set<ThreadId>();
    yield* adapter.streamEvents.pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          if (event.type === "turn.completed" && event.payload.state === "completed") {
            completedSet.add(event.threadId);
          }
        }),
      ),
      Effect.forkScoped,
    );

    const emitHost = (
      type: ProviderRuntimeEvent["type"],
      payload: Record<string, unknown>,
      extra?: Partial<ProviderRuntimeEvent>,
    ) =>
      Effect.gen(function* () {
        eventSeq += 1;
        yield* Queue.offer(nativeEvents, {
          eventId: EventId.make(`bench-evt-${eventSeq}`),
          provider,
          providerInstanceId: instanceId,
          threadId: hostId!,
          turnId: TurnId.make(`bench-host-turn-${hostTurnSeq}`),
          createdAt: "2026-12-19T00:00:00.000Z",
          type,
          payload,
          ...extra,
        } as ProviderRuntimeEvent);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
      });

    const emitReply = (
      chatId: ThreadId,
      requestId: TurnId,
      type: "working" | "update" | "final",
      text?: string,
    ) =>
      emitHost("content.delta", {
        streamKind: "assistant_text",
        delta: `${JSON.stringify({ chatId, requestId, type, ...(text ? { text } : {}) })}\n`,
      });

    // Replay 14 chats (mix of builders, reviews, follow-ups) with forced compactions,
    // a policy/tool version change, and mid-session recoveries.
    const totalChats = 14;
    const active = new Map<ThreadId, TurnId>();
    const retired = new Set<ThreadId>();
    let completedContextLeaksInRecovery = 0;
    let replayedRecordedSubmissions = 0;

    for (let i = 1; i <= totalChats; i++) {
      const chatId =
        i % 4 === 0
          ? ThreadId.make(`vibe-review:bench-${i}`)
          : ThreadId.make(`vibe-item:bench-${i}:builder`);
      yield* adapter.startSession({
        threadId: chatId,
        cwd: `/worktrees/bench-${i}`,
        runtimeMode: "full-access",
      });
      const turn = yield* adapter.sendTurn({
        threadId: chatId,
        input: `Implement ticket ${i} with clean tests.\nConstraint: keep API backwards compatible.`,
      });
      active.set(chatId, turn.turnId);
      yield* emitReply(chatId, turn.turnId, "working");

      // Send 2 follow-ups per chat to simulate active steering.
      yield* adapter.sendTurn({
        threadId: chatId,
        input: `Follow-up 1 for ticket ${i}: verify edge case A.`,
      });
      yield* emitReply(chatId, turn.turnId, "update", `Running checks for ticket ${i}`);
      yield* adapter.sendTurn({
        threadId: chatId,
        input: `Follow-up 2 for ticket ${i}: keep summary concise.`,
      });

      // Trigger forced compaction at chat 5, policy change at chat 9, and mid-submit recovery at chat 11.
      if (i === 5) {
        yield* adapter.compactSessionHistory!(chatId);
      }
      if (i === 9) {
        policyEpoch = "v2";
      }
      if (i === 11) {
        recordSharedRequestReceipt(chatId, turn.turnId, {
          kind: "recorded_submission",
          toolName: "vibe_submit_work",
          receiptId: `bench-sub-${i}`,
          summary: `Submitted ticket ${i}`,
          recordedAt: 5000,
        });
        yield* emitHost(
          "item.started",
          { itemType: "mcp_tool_call", title: "vibe_submit_work" },
          { itemId: RuntimeItemId.make("bench-interrupted-tool") },
        );
        yield* emitHost("turn.completed", { state: "completed" });
        const last = sentInputs.at(-1) ?? "";
        for (const doneChat of retired) {
          if (last.includes(doneChat)) completedContextLeaksInRecovery += 1;
        }
        const parsed = JSON.parse(last) as {
          readonly activeRecords?: ReadonlyArray<Record<string, unknown>>;
        };
        const entry = parsed.activeRecords?.find((item) => item.chatId === chatId);
        if (!legacyFullProtocol) {
          if (entry && entry.reconcileBeforeRetry !== undefined) {
            replayedRecordedSubmissions += 1;
          }
        }
      }

      // Periodically finish older chats while newer ones stay active, triggering forced recovery.
      if (active.size >= 3 || i === totalChats) {
        const toClose = [...active.entries()].slice(0, i === totalChats ? active.size : 2);
        for (const [doneId, doneTurn] of toClose) {
          yield* emitReply(doneId, doneTurn, "final", `Completed ${doneId}`);
          active.delete(doneId);
          retired.add(doneId);
        }
        if (active.size > 0) {
          yield* emitHost("turn.completed", { state: "completed" });
          const recoveryEnvelope = sentInputs.at(-1) ?? "";
          for (const doneChat of retired) {
            if (recoveryEnvelope.includes(doneChat)) {
              completedContextLeaksInRecovery += 1;
            }
          }
        }
      }
    }

    const totalInputChars = sentInputs.reduce((sum, text) => sum + text.length, 0);
    const modelCalls = sentInputs.length;
    const elapsedMs = Date.now() - startedMs;
    yield* adapter.stopAll();

    return {
      mode: legacyFullProtocol ? "baseline-full-protocol" : "compact-shared-context",
      modelCalls,
      totalInputChars,
      avgInputCharsPerCall: Math.round(totalInputChars / Math.max(1, modelCalls)),
      completedChats: completedSet.size,
      totalChats,
      completionAccuracyPct: Math.round((completedSet.size / totalChats) * 1000) / 10,
      completedContextLeaksInRecovery,
      replayedRecordedSubmissions,
      elapsedMs,
    } satisfies ReplayMetrics;
  });
}

describe("sharedContextBenchmark", () => {
  it.effect(
    "reduces active model input per call across a long multi-chat session with forced recovery while preserving 100% completion accuracy",
    () =>
      Effect.gen(function* () {
        const baseline = yield* replayLongSharedSession(true);
        const compact = yield* replayLongSharedSession(false);

        const reductionPct =
          Math.round(
            ((baseline.avgInputCharsPerCall - compact.avgInputCharsPerCall) /
              baseline.avgInputCharsPerCall) *
              1000,
          ) / 10;

        console.log(
          JSON.stringify(
            {
              benchmark: "shared-context-compaction-replay",
              baseline,
              compact,
              avgInputPerCallReductionPct: reductionPct,
            },
            null,
            2,
          ),
        );

        assert.equal(baseline.completedChats, baseline.totalChats);
        assert.equal(compact.completedChats, compact.totalChats);
        assert.equal(compact.completionAccuracyPct, 100);
        assert.equal(compact.completedContextLeaksInRecovery, 0);
        assert.equal(compact.replayedRecordedSubmissions, 0);
        assert.isBelow(compact.avgInputCharsPerCall, baseline.avgInputCharsPerCall);
        assert.isBelow(compact.totalInputChars, baseline.totalInputChars);
        assert.isAbove(reductionPct, 40);
      }),
  );
});
