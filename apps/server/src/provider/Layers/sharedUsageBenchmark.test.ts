// @effect-diagnostics preferSchemaOverJson:off globalConsoleInEffect:off globalDate:off globalDateInEffect:off - Matched before/after benchmark replays an identical mixed shared-mode workload and logs measured ledger numbers.
import {
  EventId,
  ProviderDriverKind,
  ProviderInstanceId,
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
import * as TestClock from "effect/testing/TestClock";

import type { ProviderAdapterError } from "../Errors.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import {
  publishSharedThreadObservation,
  recordSharedRequestReceipt,
} from "../sharedConversationRegistry.ts";
import { SharedUsageLedger } from "../sharedUsageLedger.ts";
import { makeSharedConversation } from "./sharedConversation.ts";
import { isSharedHost } from "./sharedConversationProtocol.ts";

type Adapter = ProviderAdapterShape<ProviderAdapterError>;

interface BenchmarkReport {
  readonly label: "baseline" | "optimized";
  readonly completedTasks: number;
  readonly expectedCompletions: number;
  readonly duplicateCompletions: number;
  readonly missedCompletions: number;
  readonly isolationLeaks: number;
  readonly totalModelCalls: number;
  readonly statusPrompts: number;
  readonly retries: number;
  readonly totalWeightedUsage: number;
  readonly weightedUsagePerCompletedTask: number;
  readonly meanResponseLatencyMs: number;
  readonly maxResponseLatencyMs: number;
}

/**
 * Replays an identical mixed 8-chat shared-mode workload (fast tasks, quiet build,
 * follow-ups, recorded submission, cancellation, and mid-run recovery) through
 * `makeSharedConversation` + `SharedUsageLedger`:
 *
 * - Baseline (`optimized = false`): `legacyPollingOnly: true`, `legacyFullProtocol: true` —
 *   full protocol repeated on every turn and periodic 60s status polling on healthy builds.
 * - Combined optimizations (`optimized = true`): `legacyPollingOnly: false`,
 *   `legacyFullProtocol: false` — local event-driven monitoring, compact protocol reference,
 *   and receipt-aware recovery.
 *
 * Token telemetry is derived deterministically from the actual wire byte length of each
 * envelope produced by `makeSharedConversation` plus accumulated shared-host context prefix
 * (realistic cached prefix + uncached delta + reply output tokens).
 */
function runMatchedSharedWorkload(optimized: boolean) {
  return Effect.gen(function* () {
    const provider = ProviderDriverKind.make("codex");
    const instanceId = ProviderInstanceId.make(
      optimized ? "bench-shared-optimized" : "bench-shared-baseline",
    );
    let simMs = 0;
    const ledger = new SharedUsageLedger({ nowMs: () => 1_760_000_000_000 + simMs });

    const nativeEvents = yield* Queue.unbounded<ProviderRuntimeEvent>();
    const sessions = new Map<ThreadId, ProviderSession>();
    let hostId: ThreadId | undefined;
    let hostTurnSeq = 0;
    let evtSeq = 0;
    let contextPrefixTokens = 1_200;
    let cumulativeInput = 0;
    let cumulativeCached = 0;
    let cumulativeOutput = 0;

    const fast1 = ThreadId.make("mix-fast-1");
    const fast2 = ThreadId.make("mix-fast-2");
    const buildChat = ThreadId.make("mix-build-1");
    const follow1 = ThreadId.make("mix-followup-1");
    const follow2 = ThreadId.make("mix-followup-2");
    const submitChat = ThreadId.make("mix-submit-1");
    const recoveryChat = ThreadId.make("mix-recovery-1");
    const cancelChat = ThreadId.make("mix-cancel-1");

    const expectedTaskChats = [fast1, fast2, buildChat, follow1, follow2, submitChat, recoveryChat];
    const allChats = [...expectedTaskChats, cancelChat];

    const turnIds = new Map<ThreadId, TurnId>();
    const doneReadyAt = new Map<ThreadId, number>();
    const completionCounts = new Map<ThreadId, number>();
    const completionLatenciesMs: Array<number> = [];
    const retiredChats = new Set<ThreadId>();
    let isolationLeaks = 0;

    const emitHostEvent = (
      type: ProviderRuntimeEvent["type"],
      payload: Record<string, unknown>,
      turnId: TurnId,
    ) => {
      if (!hostId) return;
      evtSeq += 1;
      Queue.offerUnsafe(nativeEvents, {
        eventId: EventId.make(`bm-evt-${evtSeq}`),
        provider,
        providerInstanceId: instanceId,
        threadId: hostId,
        turnId,
        createdAt: new Date(1_760_000_000_000 + simMs).toISOString(),
        type,
        payload,
      } as unknown as ProviderRuntimeEvent);
    };

    const makeReplyLine = (
      chatId: ThreadId,
      type: "working" | "update" | "final",
      text?: string,
    ) => {
      const requestId = turnIds.get(chatId);
      if (!requestId) return "";
      return `${JSON.stringify({ chatId, requestId, type, ...(text ? { text } : {}) })}\n`;
    };

    const emitCumulativeUsageForCall = (
      turnId: TurnId,
      envelopeChars: number,
      replyChars: number,
    ) => {
      const uncachedInput = Math.max(24, Math.ceil(envelopeChars / 4));
      const cachedInput = contextPrefixTokens;
      const output = Math.max(16, Math.ceil(replyChars / 4));
      cumulativeInput += uncachedInput + cachedInput;
      cumulativeCached += cachedInput;
      cumulativeOutput += output;
      contextPrefixTokens += Math.round(uncachedInput * 0.5 + output);

      emitHostEvent(
        "thread.token-usage.updated",
        {
          usage: {
            total: {
              inputTokens: cumulativeInput,
              cachedInputTokens: cumulativeCached,
              outputTokens: cumulativeOutput,
            },
            last: {
              inputTokens: uncachedInput + cachedInput,
              cachedInputTokens: cachedInput,
              outputTokens: output,
            },
          },
        },
        turnId,
      );
    };

    let statusUpdateSeq = 0;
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
            model: input.modelSelection?.model ?? "gpt-5.3-codex",
            runtimeMode: input.runtimeMode,
            createdAt: new Date(1_760_000_000_000 + simMs).toISOString(),
            updatedAt: new Date(1_760_000_000_000 + simMs).toISOString(),
          };
          sessions.set(input.threadId, session);
          return session;
        }),
      ),
      sendTurn: vi.fn((input: ProviderSendTurnInput) =>
        Effect.sync(() => {
          const raw = input.input ?? "";
          const turnId =
            input.liveSteerTarget?.activeTurnId ?? TurnId.make(`bm-host-turn-${++hostTurnSeq}`);
          const parsed = JSON.parse(raw) as {
            type?: string;
            chatId?: ThreadId;
            pending?: Array<{ readonly chatId: ThreadId }>;
            activeRecords?: Array<{ readonly chatId: ThreadId }>;
          };

          // Verify retired chats never leak back into recovery envelopes.
          if (
            parsed.type === "missingReplies" ||
            parsed.type === "statusCheck" ||
            parsed.type === "eventWake"
          ) {
            const listed = new Set<string>([
              ...(parsed.pending ?? []).map((p) => p.chatId),
              ...(parsed.activeRecords ?? []).map((r) => r.chatId),
            ]);
            for (const retired of retiredChats) {
              if (listed.has(retired)) isolationLeaks += 1;
            }
          }

          if (
            parsed.type === "statusCheck" ||
            parsed.type === "eventWake" ||
            parsed.type === "missingReplies"
          ) {
            const replies: Array<string> = [];
            for (const entry of parsed.pending ?? []) {
              if (doneReadyAt.has(entry.chatId) && !retiredChats.has(entry.chatId)) {
                replies.push(makeReplyLine(entry.chatId, "final", `Completed ${entry.chatId}`));
                retiredChats.add(entry.chatId);
              } else if (!retiredChats.has(entry.chatId)) {
                statusUpdateSeq += 1;
                replies.push(
                  makeReplyLine(
                    entry.chatId,
                    "update",
                    `Still running ${entry.chatId} (step ${statusUpdateSeq})`,
                  ),
                );
              }
            }
            const deltaText = replies.join("");
            if (deltaText.length > 0) {
              emitHostEvent(
                "content.delta",
                { streamKind: "assistant_text", delta: deltaText },
                turnId,
              );
            }
            emitCumulativeUsageForCall(turnId, raw.length, deltaText.length);
          } else {
            // Regular task request, follow-up, or cancel steer: bill realistic tokens for this envelope.
            emitCumulativeUsageForCall(turnId, raw.length, 64);
          }

          return { threadId: input.threadId, turnId };
        }),
      ),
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
        wakeCoalesceMs: 200,
        maxActiveRequests: 8,
        legacyPollingOnly: !optimized,
        legacyFullProtocol: !optimized,
        usageLedger: ledger,
      },
    );

    yield* adapter.streamEvents.pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          if (event.type !== "turn.completed") return;
          if (event.payload.state === "completed") {
            completionCounts.set(event.threadId, (completionCounts.get(event.threadId) ?? 0) + 1);
            const readyAt = doneReadyAt.get(event.threadId);
            if (readyAt !== undefined) {
              completionLatenciesMs.push(Math.max(0, simMs - readyAt));
            }
          }
        }),
      ),
      Effect.forkScoped,
    );

    const flush = Effect.gen(function* () {
      for (let i = 0; i < 6; i += 1) {
        yield* Effect.yieldNow;
      }
    });

    const advance = (ms: number) =>
      Effect.gen(function* () {
        simMs += ms;
        yield* flush;
        yield* TestClock.adjust(`${ms} millis`);
        yield* flush;
      });

    // 1. Start all 8 mixed chats with identical inputs.
    for (const chatId of allChats) {
      yield* adapter.startSession({
        threadId: chatId,
        cwd: `/worktrees/${chatId}`,
        runtimeMode: "full-access",
        modelSelection: { instanceId, model: "gpt-5.3-codex" },
      });
      const turn = yield* adapter.sendTurn({
        threadId: chatId,
        input: `Execute task ${chatId} with clean tests and verification.`,
        modelSelection: { instanceId, model: "gpt-5.3-codex" },
      });
      turnIds.set(chatId, turn.turnId);
      emitHostEvent(
        "content.delta",
        { streamKind: "assistant_text", delta: makeReplyLine(chatId, "working") },
        TurnId.make(`bm-host-turn-${hostTurnSeq}`),
      );
      yield* flush;
    }

    // 2. Follow-ups on two active chats (exercises full vs compact protocol envelopes).
    for (const followChat of [follow1, follow2]) {
      yield* adapter.sendTurn({
        threadId: followChat,
        input: `Follow-up 1 for ${followChat}: verify boundary conditions.`,
      });
      emitHostEvent(
        "content.delta",
        {
          streamKind: "assistant_text",
          delta: makeReplyLine(followChat, "update", "Checking edge cases"),
        },
        TurnId.make(`bm-host-turn-${hostTurnSeq}`),
      );
      yield* flush;

      yield* adapter.sendTurn({
        threadId: followChat,
        input: `Follow-up 2 for ${followChat}: keep summary concise.`,
      });
      doneReadyAt.set(followChat, simMs);
      retiredChats.add(followChat);
      emitHostEvent(
        "content.delta",
        {
          streamKind: "assistant_text",
          delta: makeReplyLine(followChat, "final", `Completed ${followChat}`),
        },
        TurnId.make(`bm-host-turn-${hostTurnSeq}`),
      );
      yield* flush;
    }

    // 3. Long quiet build runs for 6 minutes while fast tasks & submissions complete.
    publishSharedThreadObservation(buildChat, {
      kind: "process.started",
      processId: "bm-build",
      label: "pnpm build",
      pid: 42001,
    });
    publishSharedThreadObservation(fast1, {
      kind: "process.started",
      processId: "bm-fast-1",
      label: "vitest unit",
      pid: 42002,
    });
    publishSharedThreadObservation(recoveryChat, {
      kind: "process.started",
      processId: "bm-recovery",
      label: "lint",
      pid: 42003,
    });

    // t=5s: fast-1 exits cleanly -> immediate eventWake in optimized, waits for 60s statusCheck in baseline.
    yield* advance(5_000);
    doneReadyAt.set(fast1, simMs);
    publishSharedThreadObservation(fast1, {
      kind: "process.exited",
      processId: "bm-fast-1",
      label: "vitest unit",
      exitCode: 0,
    });
    yield* advance(500);

    // t=20s: fast-2 completes directly.
    yield* advance(15_000);
    doneReadyAt.set(fast2, simMs);
    retiredChats.add(fast2);
    emitHostEvent(
      "content.delta",
      {
        streamKind: "assistant_text",
        delta: makeReplyLine(fast2, "final", "Completed mix-fast-2"),
      },
      TurnId.make(`bm-host-turn-${hostTurnSeq}`),
    );
    yield* flush;

    // t=30s: cancel mix-cancel-1.
    yield* advance(10_000);
    yield* adapter.interruptTurn(cancelChat, turnIds.get(cancelChat)!);
    retiredChats.add(cancelChat);
    yield* flush;

    // t=45s: submit-1 records a submission receipt -> optimized wakes immediately, baseline waits for next poll.
    yield* advance(15_000);
    doneReadyAt.set(submitChat, simMs);
    recordSharedRequestReceipt(submitChat, turnIds.get(submitChat)!, {
      kind: "recorded_submission",
      toolName: "vibe_submit_work",
      receiptId: "bm-submit-1",
      summary: "Submitted work",
      recordedAt: simMs,
    });
    yield* advance(500);

    // 6 minutes of quiet healthy build heartbeats (baseline keeps polling every 60s; optimized stays quiet).
    for (let minute = 0; minute < 6; minute += 1) {
      yield* advance(30_000);
      publishSharedThreadObservation(buildChat, {
        kind: "process.alive",
        processId: "bm-build",
        label: "pnpm build",
      });
      publishSharedThreadObservation(recoveryChat, {
        kind: "process.alive",
        processId: "bm-recovery",
        label: "lint",
      });
      yield* advance(30_000);
    }

    // Build and recovery tasks finish cleanly.
    doneReadyAt.set(buildChat, simMs);
    publishSharedThreadObservation(buildChat, {
      kind: "process.exited",
      processId: "bm-build",
      label: "pnpm build",
      exitCode: 0,
    });
    doneReadyAt.set(recoveryChat, simMs);
    publishSharedThreadObservation(recoveryChat, {
      kind: "process.exited",
      processId: "bm-recovery",
      label: "lint",
      exitCode: 0,
    });

    // Advance 500ms (optimized finishes right away via eventWake), then step up to 4 minutes
    // in 30s increments so baseline's periodic status check also completes all remaining tasks.
    yield* advance(500);
    for (let step = 0; step < 8; step += 1) {
      yield* advance(30_000);
    }
    yield* flush;

    const snap = ledger.snapshot(1_760_000_000_000 + simMs);
    const host = snap.hosts[0]!;

    // Verify exact-once host conservation holds in both baseline and optimized runs.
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

    let duplicateCompletions = 0;
    let missedCompletions = 0;
    for (const chatId of expectedTaskChats) {
      const count = completionCounts.get(chatId) ?? 0;
      if (count === 0) missedCompletions += 1;
      if (count > 1) duplicateCompletions += count - 1;
    }

    const meanResponseLatencyMs =
      completionLatenciesMs.length > 0
        ? Math.round(
            completionLatenciesMs.reduce((a, b) => a + b, 0) / completionLatenciesMs.length,
          )
        : 0;
    const maxResponseLatencyMs =
      completionLatenciesMs.length > 0 ? Math.max(...completionLatenciesMs) : 0;

    return {
      label: optimized ? "optimized" : "baseline",
      completedTasks: host.completedTasks,
      expectedCompletions: expectedTaskChats.length,
      duplicateCompletions,
      missedCompletions,
      isolationLeaks,
      totalModelCalls: host.hostTotal.modelCalls,
      statusPrompts: host.sharedOverhead.statusPrompts,
      retries: host.sharedOverhead.retries,
      totalWeightedUsage: host.hostTotal.weightedUsage,
      weightedUsagePerCompletedTask: host.weightedUsagePerCompletedTask ?? 0,
      meanResponseLatencyMs,
      maxResponseLatencyMs,
    } satisfies BenchmarkReport;
  });
}

describe("Shared mode combined usage benchmark", () => {
  it.effect(
    "measures baseline vs combined optimizations on the same mixed workload via SharedUsageLedger",
    () =>
      Effect.gen(function* () {
        const baseline = yield* runMatchedSharedWorkload(false);
        const optimized = yield* runMatchedSharedWorkload(true);

        const weightedReductionPct =
          baseline.weightedUsagePerCompletedTask > 0
            ? Math.round(
                ((baseline.weightedUsagePerCompletedTask -
                  optimized.weightedUsagePerCompletedTask) /
                  baseline.weightedUsagePerCompletedTask) *
                  1000,
              ) / 10
            : 0;

        console.log(
          JSON.stringify(
            {
              benchmark: "shared-mode-usage-before-after",
              baseline,
              optimized,
              weightedUsagePerTaskReductionPct: weightedReductionPct,
            },
            null,
            2,
          ),
        );

        // Zero missed or duplicate completions and zero cross-chat isolation leaks in both runs.
        assert.strictEqual(baseline.completedTasks, baseline.expectedCompletions);
        assert.strictEqual(optimized.completedTasks, optimized.expectedCompletions);
        assert.strictEqual(baseline.duplicateCompletions, 0);
        assert.strictEqual(optimized.duplicateCompletions, 0);
        assert.strictEqual(baseline.missedCompletions, 0);
        assert.strictEqual(optimized.missedCompletions, 0);
        assert.strictEqual(baseline.isolationLeaks, 0);
        assert.strictEqual(optimized.isolationLeaks, 0);

        // Combined optimizations materially reduce weighted usage per completed task & response latency.
        assert.isTrue(
          optimized.weightedUsagePerCompletedTask < baseline.weightedUsagePerCompletedTask,
          `Expected optimized weighted usage/task (${optimized.weightedUsagePerCompletedTask}) < baseline (${baseline.weightedUsagePerCompletedTask})`,
        );
        assert.isTrue(
          optimized.meanResponseLatencyMs < baseline.meanResponseLatencyMs,
          `Expected optimized mean response latency (${optimized.meanResponseLatencyMs}ms) < baseline (${baseline.meanResponseLatencyMs}ms)`,
        );
      }),
  );
});
