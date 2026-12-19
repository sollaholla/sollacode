// @effect-diagnostics preferSchemaOverJson:off,globalConsoleInEffect:off - Benchmark harness parses protocol envelopes and prints comparison metrics.
import {
  EventId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type ProviderRuntimeEvent,
} from "@t3tools/contracts";
// @effect-diagnostics preferSchemaOverJson:off,globalConsoleInEffect:off - Benchmark harness parses protocol envelopes and prints comparison metrics.
import { assert, describe, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
// @effect-diagnostics preferSchemaOverJson:off,globalConsoleInEffect:off - Benchmark harness parses protocol envelopes and prints comparison metrics.
import { publishSharedThreadObservation } from "../sharedConversationRegistry.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import type { ProviderAdapterError } from "../Errors.ts";
// @effect-diagnostics preferSchemaOverJson:off,globalConsoleInEffect:off - Benchmark harness parses protocol envelopes and prints comparison metrics.
import { makeSharedConversation } from "./sharedConversation.ts";
// @effect-diagnostics preferSchemaOverJson:off,globalConsoleInEffect:off - Benchmark harness parses protocol envelopes and prints comparison metrics.
import { isSharedHost } from "./sharedConversationProtocol.ts";

type Adapter = ProviderAdapterShape<ProviderAdapterError>;

interface WorkloadMetrics {
  readonly modelWakeups: number;
  readonly idleChecksOnHealthyWork: number;
  readonly stallProbesOnStuckWork: number;
  readonly promptVolumeChars: number;
  readonly stallDetectionMs: number | null;
  readonly shortJobResponseMs: number | null;
  readonly buildResponseMs: number | null;
  readonly submissionResponseMs: number | null;
  readonly completedChats: number;
  readonly failedChats: number;
  readonly cancelledChats: number;
  readonly duplicateFinals: number;
  readonly lostActions: number;
}

/**
 * Replays an identical 6-chat mixed workload through `makeSharedConversation`
 * under either `legacyPollingOnly: true` (baseline timer-only polling) or
 * `legacyPollingOnly: false` (event-driven local monitoring + per-request stall
 * detection), measuring wakeups, prompt volume, stall latency, and response time.
 */
function runMatchedMixedWorkload(legacyPollingOnly: boolean) {
  return Effect.gen(function* () {
    const stream = yield* Queue.unbounded<ProviderRuntimeEvent>();
    let hostId: ThreadId | undefined;
    let hostTurnSeq = 0;
    let evtSeq = 0;
    let nowSimulatedMs = 0;
    let modelWakeups = 0;
    let idleChecksOnHealthyWork = 0;
    let stallProbesOnStuckWork = 0;
    let promptVolumeChars = 0;
    let stallDetectionMs: number | null = null;
    let shortJobResponseMs: number | null = null;
    let buildResponseMs: number | null = null;
    let submissionResponseMs: number | null = null;
    const completedCounts = new Map<string, number>();

    const shortChat = ThreadId.make("wl-short");
    const buildChat = ThreadId.make("wl-quiet-build");
    const noisyChat = ThreadId.make("wl-noisy-stuck");
    const silentChat = ThreadId.make("wl-silent-stuck");
    const cancelChat = ThreadId.make("wl-cancel");
    const submitChat = ThreadId.make("wl-submitted");

    const turnIds = new Map<ThreadId, TurnId>();
    const emitDelta = (text: string) => {
      if (!hostId) return;
      Queue.offerUnsafe(stream, {
        eventId: EventId.make(`evt-${++evtSeq}`),
        provider: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        threadId: hostId,
        turnId: TurnId.make(`native-turn-${hostTurnSeq}`),
        createdAt: "2026-01-01T00:00:00.000Z",
        type: "content.delta",
        payload: { streamKind: "assistant_text", delta: text },
      } as ProviderRuntimeEvent);
    };
    const reply = (
      chatId: ThreadId,
      type: "working" | "waiting" | "update" | "final",
      text?: string,
    ) => {
      const requestId = turnIds.get(chatId);
      if (!requestId) return "";
      return `${JSON.stringify({ chatId, requestId, type, ...(text ? { text } : {}) })}\n`;
    };

    // Track when underlying local work finishes so even a baseline statusCheck can close it.
    let shortDoneAt: number | null = null;
    let buildDoneAt: number | null = null;
    let submitRecordedAt: number | null = null;

    const native = {
      provider: "codex",
      capabilities: {
        sessionModelSwitch: "in-session",
        liveSteering: "supported",
        messageDeliveryReceipts: false,
      },
      startSession: vi.fn((input: { readonly threadId: ThreadId; readonly cwd?: string }) =>
        Effect.sync(() => {
          if (isSharedHost(input.threadId)) hostId = input.threadId;
          return {
            threadId: input.threadId,
            provider: "codex" as const,
            providerInstanceId: ProviderInstanceId.make("codex"),
            status: "ready" as const,
            cwd: input.cwd ?? "/",
            runtimeMode: "full-access" as const,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          };
        }),
      ),
      sendTurn: vi.fn(
        (input: {
          readonly threadId: ThreadId;
          readonly input?: string;
          readonly liveSteerTarget?: { readonly activeTurnId: TurnId };
        }) =>
          Effect.sync(() => {
            const raw = input.input ?? "";
            const turnId =
              input.liveSteerTarget?.activeTurnId ?? TurnId.make(`native-turn-${++hostTurnSeq}`);
            const parsed = JSON.parse(raw) as {
              type?: string;
              pending?: Array<{
                chatId: ThreadId;
                requestId: TurnId;
                events?: Array<{ kind: string }>;
              }>;
            };

            if (parsed.type === "statusCheck" || parsed.type === "eventWake") {
              modelWakeups += 1;
              promptVolumeChars += raw.length;
              const pendingList = parsed.pending ?? [];
              const replies: string[] = [];

              for (const entry of pendingList) {
                if (entry.chatId === silentChat || entry.chatId === noisyChat) {
                  stallDetectionMs ??= nowSimulatedMs;
                  stallProbesOnStuckWork += 1;
                }
                if (entry.chatId === shortChat && shortDoneAt !== null) {
                  replies.push(reply(shortChat, "final", "Short job passed"));
                } else if (entry.chatId === buildChat && buildDoneAt !== null) {
                  replies.push(reply(buildChat, "final", "Build succeeded"));
                } else if (entry.chatId === submitChat && submitRecordedAt !== null) {
                  replies.push(
                    reply(submitChat, "final", "Submission already recorded\nAGENT_STOP"),
                  );
                } else if (entry.chatId === buildChat) {
                  // Idle poll of a still-running healthy build (wasted context replay!).
                  idleChecksOnHealthyWork += 1;
                  replies.push(reply(buildChat, "working"));
                }
              }
              if (replies.length > 0) {
                emitDelta(replies.join(""));
              }
            }
            return { threadId: input.threadId, turnId };
          }),
      ),
      interruptTurn: vi.fn(() => Effect.void),
      stopSession: vi.fn(() => Effect.void),
      hasSession: vi.fn(() => Effect.succeed(false)),
      listSessions: vi.fn(() => Effect.succeed([])),
      stopAll: vi.fn(() => Effect.void),
      readThread: vi.fn((threadId: ThreadId) => Effect.succeed({ threadId, turns: [] })),
      rollbackThread: vi.fn((threadId: ThreadId) => Effect.succeed({ threadId, turns: [] })),
      respondToRequest: vi.fn(() => Effect.void),
      respondToUserInput: vi.fn(() => Effect.void),
      streamEvents: Stream.fromQueue(stream),
    } as unknown as Adapter;

    const adapter = yield* makeSharedConversation(
      native,
      ProviderInstanceId.make("codex"),
      "/",
      Effect.succeed(true),
      undefined,
      {
        wakeCoalesceMs: 200,
        legacyPollingOnly,
      },
    );

    const terminalStates = new Map<ThreadId, string>();
    yield* adapter.streamEvents.pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          if (event.type !== "turn.completed") return;
          completedCounts.set(event.threadId, (completedCounts.get(event.threadId) ?? 0) + 1);
          terminalStates.set(event.threadId, event.payload.state);
          if (event.threadId === shortChat && shortDoneAt !== null && shortJobResponseMs === null) {
            shortJobResponseMs = nowSimulatedMs - shortDoneAt;
          }
          if (event.threadId === buildChat && buildDoneAt !== null && buildResponseMs === null) {
            buildResponseMs = nowSimulatedMs - buildDoneAt;
          }
          if (
            event.threadId === submitChat &&
            submitRecordedAt !== null &&
            submissionResponseMs === null
          ) {
            submissionResponseMs = nowSimulatedMs - submitRecordedAt;
          }
        }),
      ),
      Effect.forkScoped,
    );

    const allChats = [shortChat, buildChat, noisyChat, silentChat, cancelChat, submitChat];
    for (const id of allChats) {
      yield* adapter.startSession({
        threadId: id,
        provider: ProviderDriverKind.make("codex"),
        runtimeMode: "full-access",
      });
      const turn = yield* adapter.sendTurn({ threadId: id, input: `Start ${id}` });
      turnIds.set(id, turn.turnId);
    }

    const advance = (ms: number) =>
      Effect.gen(function* () {
        nowSimulatedMs += ms;
        yield* Effect.yieldNow;
        yield* TestClock.adjust(`${ms} millis`);
        yield* Effect.yieldNow;
      });

    // t=0s: quiet build starts, noisy job starts.
    publishSharedThreadObservation(buildChat, {
      kind: "process.started",
      processId: "quiet-build",
      label: "tsc --build",
      pid: 9001,
    });
    publishSharedThreadObservation(shortChat, {
      kind: "process.started",
      processId: "short-test",
      label: "vitest",
      pid: 9002,
    });
    yield* advance(15_000);

    // t=15s: short job exits cleanly & submitChat records a durable submission concurrently.
    shortDoneAt = nowSimulatedMs;
    submitRecordedAt = nowSimulatedMs;
    publishSharedThreadObservation(shortChat, {
      kind: "process.exited",
      processId: "short-test",
      label: "vitest",
      exitCode: 0,
    });
    publishSharedThreadObservation(submitChat, {
      kind: "tool.receipt",
      toolName: "vibe_submit_work",
      receiptKind: "recorded_submission",
      receiptId: "sub-wl-1",
      summary: "vibe_submit_work recorded",
    });
    yield* advance(300);

    // t=45s: user cancels cancelChat.
    yield* advance(29_700);
    yield* adapter.interruptTurn(cancelChat, turnIds.get(cancelChat));
    yield* advance(1_000);

    // t=46s..1020s (17 min): quiet build stays alive cleanly until t=960s (16 min),
    // noisyChat spams repetitive heartbeats, silentChat stays silent (both stuck siblings time out at 600s).
    for (let tick = 0; tick < 33; tick++) {
      const stepMs = 30_000;
      if (nowSimulatedMs < 960_000) {
        publishSharedThreadObservation(buildChat, {
          kind: "process.alive",
          processId: "quiet-build",
          label: "tsc --build",
          pid: 9001,
        });
      }
      if (nowSimulatedMs >= 960_000 && buildDoneAt === null) {
        buildDoneAt = nowSimulatedMs;
        publishSharedThreadObservation(buildChat, {
          kind: "process.exited",
          processId: "quiet-build",
          label: "tsc --build",
          exitCode: 0,
        });
      }
      publishSharedThreadObservation(noisyChat, {
        kind: "log.advanced",
        sourceId: "noisy.log",
        bytesAdded: 16,
        offset: (tick + 1) * 16,
        meaningful: false,
        summary: "still waiting...",
      });
      yield* advance(stepMs);
    }

    let completedChats = 0;
    let failedChats = 0;
    let cancelledChats = 0;
    for (const state of terminalStates.values()) {
      if (state === "completed") completedChats += 1;
      else if (state === "failed") failedChats += 1;
      else if (state === "interrupted") cancelledChats += 1;
    }
    let duplicateFinals = 0;
    for (const count of completedCounts.values()) {
      if (count > 1) duplicateFinals += count - 1;
    }
    const lostActions = allChats.filter((id) => !terminalStates.has(id)).length;

    return {
      modelWakeups,
      idleChecksOnHealthyWork,
      stallProbesOnStuckWork,
      promptVolumeChars,
      stallDetectionMs,
      shortJobResponseMs,
      buildResponseMs,
      submissionResponseMs,
      completedChats,
      failedChats,
      cancelledChats,
      duplicateFinals,
      lostActions,
    } satisfies WorkloadMetrics;
  });
}

describe("Shared mode matched before/after mixed-workload benchmark", () => {
  it.effect(
    "reduces idle model wakeups and response latency with zero lost or duplicate actions",
    () =>
      Effect.gen(function* () {
        const before = yield* runMatchedMixedWorkload(true);
        const after = yield* runMatchedMixedWorkload(false);

        // Emit structured comparison report for verification logs.
        console.log(
          JSON.stringify(
            {
              benchmark: "shared-mode-mixed-workload",
              before,
              after,
            },
            null,
            2,
          ),
        );

        // Correctness invariants: every chat terminates cleanly with zero lost or duplicate actions.
        assert.equal(after.lostActions, 0);
        assert.equal(after.duplicateFinals, 0);
        assert.equal(after.completedChats, 3); // short, quiet-build, submitted
        assert.equal(after.failedChats, 2); // silent-stuck, noisy-stuck
        assert.equal(after.cancelledChats, 1); // cancelled

        // Efficiency gains: zero idle polls on healthy quiet builds & dramatically faster response times.
        assert.equal(after.idleChecksOnHealthyWork, 0);
        assert.isAbove(before.idleChecksOnHealthyWork, 0);
        assert.isBelow(after.idleChecksOnHealthyWork, before.idleChecksOnHealthyWork);
        assert.isAbove(after.stallProbesOnStuckWork, 0);
        assert.isNotNull(after.shortJobResponseMs);
        assert.isNotNull(before.shortJobResponseMs);
        assert.isBelow(after.shortJobResponseMs!, before.shortJobResponseMs!);
        assert.isBelow(after.shortJobResponseMs!, 1_000);
        assert.isNotNull(after.submissionResponseMs);
        assert.isBelow(after.submissionResponseMs!, 1_000);
        assert.isNotNull(after.buildResponseMs);
        assert.isBelow(after.buildResponseMs!, 35_000);
        // Stuck siblings detected on schedule without being hidden by busy neighbours or noisy logs.
        assert.isNotNull(after.stallDetectionMs);
        assert.isAtMost(after.stallDetectionMs!, 150_000);
      }),
  );
});
