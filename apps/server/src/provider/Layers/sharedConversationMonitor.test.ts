// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off - Real temp-file log rotation, watcher disposal, and protocol JSON envelope tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  EventId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type ProviderRuntimeEvent,
} from "@t3tools/contracts";
import { assert, describe, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  clearSharedHost,
  publishSharedHostObservation,
  publishSharedThreadObservation,
  sharedHostOwnsChat,
} from "../sharedConversationRegistry.ts";
import { SharedRequestMonitor, normalizeLogChunkForLiveness } from "../sharedRequestMonitor.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import type { ProviderAdapterError } from "../Errors.ts";
import { makeSharedConversation } from "./sharedConversation.ts";
import { isSharedHost, sharedReplyReader } from "./sharedConversationProtocol.ts";

type Adapter = ProviderAdapterShape<ProviderAdapterError>;

function makeFakeSharedFixture(options?: {
  readonly liveSteering?: "supported" | "unsupported";
  readonly wakeCoalesceMs?: number;
  readonly legacyPollingOnly?: boolean;
}) {
  return Effect.gen(function* () {
    const stream = yield* Queue.unbounded<ProviderRuntimeEvent>();
    let hostId: ThreadId | undefined;
    let hostTurnSeq = 0;
    let evtSeq = 0;
    let activeHostTurnId: TurnId | undefined;
    const sendTurnCalls: Array<{ readonly threadId: ThreadId; readonly input: string }> = [];
    const interruptTurnCalls: Array<{
      readonly threadId: ThreadId;
      readonly turnId?: TurnId | undefined;
    }> = [];
    const approvalResponses: Array<{ readonly requestId: string; readonly decision: string }> = [];
    const userInputResponses: Array<{
      readonly requestId: string;
      readonly answers: Record<string, string>;
    }> = [];

    const native = {
      provider: "codex",
      capabilities: {
        sessionModelSwitch: "in-session",
        liveSteering: options?.liveSteering ?? "supported",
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
            const text = input.input ?? "";
            sendTurnCalls.push({ threadId: input.threadId, input: text });
            const turnId =
              input.liveSteerTarget?.activeTurnId ?? TurnId.make(`native-turn-${++hostTurnSeq}`);
            activeHostTurnId = turnId;
            return { threadId: input.threadId, turnId };
          }),
      ),
      interruptTurn: vi.fn((threadId: ThreadId, turnId?: TurnId) =>
        Effect.sync(() => {
          interruptTurnCalls.push({ threadId, turnId });
        }),
      ),
      stopSession: vi.fn(() => Effect.void),
      hasSession: vi.fn(() => Effect.succeed(false)),
      listSessions: vi.fn(() => Effect.succeed([])),
      stopAll: vi.fn(() => Effect.void),
      readThread: vi.fn((threadId: ThreadId) => Effect.succeed({ threadId, turns: [] })),
      rollbackThread: vi.fn((threadId: ThreadId) => Effect.succeed({ threadId, turns: [] })),
      respondToRequest: vi.fn((_threadId: ThreadId, requestId: string, decision: string) =>
        Effect.sync(() => {
          approvalResponses.push({ requestId, decision });
        }),
      ),
      respondToUserInput: vi.fn(
        (_threadId: ThreadId, requestId: string, answers: Record<string, string>) =>
          Effect.sync(() => {
            userInputResponses.push({ requestId, answers });
          }),
      ),
      streamEvents: Stream.fromQueue(stream),
    } as unknown as Adapter;

    const adapter = yield* makeSharedConversation(
      native,
      ProviderInstanceId.make("codex"),
      "/",
      Effect.succeed(true),
      undefined,
      {
        wakeCoalesceMs: options?.wakeCoalesceMs ?? 200,
        legacyPollingOnly: options?.legacyPollingOnly,
      },
    );

    const emitted = yield* Queue.unbounded<ProviderRuntimeEvent>();
    const emittedLog: Array<ProviderRuntimeEvent> = [];
    yield* adapter.streamEvents.pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          emittedLog.push(event);
        }).pipe(Effect.andThen(Queue.offer(emitted, event))),
      ),
      Effect.forkScoped,
    );

    const emitHost = (
      event: Omit<
        ProviderRuntimeEvent,
        "eventId" | "provider" | "providerInstanceId" | "threadId" | "createdAt"
      >,
    ) => {
      if (!hostId) throw new Error("host not started");
      Queue.offerUnsafe(stream, {
        ...event,
        eventId: EventId.make(`evt-${++evtSeq}`),
        provider: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        threadId: hostId,
        createdAt: "2026-01-01T00:00:00.000Z",
      } as ProviderRuntimeEvent);
    };

    const delta = (text: string) =>
      emitHost({
        type: "content.delta",
        turnId: activeHostTurnId ?? TurnId.make(`native-turn-${hostTurnSeq}`),
        payload: { streamKind: "assistant_text", delta: text },
      } as never);

    const reply = (
      chatId: ThreadId,
      requestId: TurnId,
      type: "working" | "waiting" | "update" | "final",
      text?: string,
    ) => `${JSON.stringify({ chatId, requestId, type, ...(text ? { text } : {}) })}\n`;

    const takeAllEmitted = () => Effect.sync(() => emittedLog.splice(0, emittedLog.length));
    const nextOfType = (type: ProviderRuntimeEvent["type"]) =>
      Effect.gen(function* () {
        while (true) {
          const event = yield* Queue.take(emitted);
          const idx = emittedLog.indexOf(event);
          if (idx !== -1) emittedLog.splice(idx, 1);
          if (event.type === type) return event;
        }
      });

    return {
      adapter,
      native,
      sendTurnCalls,
      interruptTurnCalls,
      approvalResponses,
      userInputResponses,
      getHostId: () => hostId,
      getActiveTurnId: () => activeHostTurnId ?? TurnId.make(`native-turn-${hostTurnSeq}`),
      emitHost,
      delta,
      reply,
      takeAllEmitted,
      nextOfType,
    };
  });
}

describe("SharedRequestMonitor & event-driven sharedConversation", () => {
  it.effect(
    "defers idle status checks during quiet healthy builds while detecting a stuck sibling and noisy-log sibling independently",
    () =>
      Effect.gen(function* () {
        const fx = yield* makeFakeSharedFixture({ wakeCoalesceMs: 200 });
        const buildChat = ThreadId.make("chat-quiet-build");
        const noisyChat = ThreadId.make("chat-noisy-stuck");
        const silentChat = ThreadId.make("chat-silent-stuck");

        for (const id of [buildChat, noisyChat, silentChat]) {
          yield* fx.adapter.startSession({
            threadId: id,
            provider: ProviderDriverKind.make("codex"),
            runtimeMode: "full-access",
          });
        }
        const buildTurn = yield* fx.adapter.sendTurn({ threadId: buildChat, input: "Run build" });
        const noisyTurn = yield* fx.adapter.sendTurn({ threadId: noisyChat, input: "Run noisy" });
        const silentTurn = yield* fx.adapter.sendTurn({
          threadId: silentChat,
          input: "Run silent",
        });
        const initialCalls = fx.sendTurnCalls.length;

        // Build chat starts a quiet healthy process (no stdout for minutes).
        assert.equal(
          publishSharedThreadObservation(buildChat, {
            kind: "process.started",
            processId: "cargo-build",
            label: "cargo build",
            pid: 4242,
          }),
          true,
        );
        // Yield so observation fiber processes it.
        yield* Effect.yieldNow;
        yield* TestClock.adjust("1 seconds");

        // Advance 90s while noisyChat emits only repetitive heartbeat noise and buildChat stays alive quietly.
        for (let step = 0; step < 3; step++) {
          publishSharedThreadObservation(noisyChat, {
            kind: "log.advanced",
            sourceId: "noisy.log",
            bytesAdded: 24,
            offset: (step + 1) * 24,
            meaningful: false,
            summary: "still waiting...",
          });
          publishSharedThreadObservation(buildChat, {
            kind: "process.alive",
            processId: "cargo-build",
            label: "cargo build",
            pid: 4242,
          });
          yield* Effect.yieldNow;
          yield* TestClock.adjust("30 seconds");
        }

        // At 90s+: silentChat and noisyChat MUST be probed, while quiet healthy buildChat is NOT probed!
        const probeCalls = fx.sendTurnCalls.slice(initialCalls);
        assert.isAtLeast(probeCalls.length, 1);
        const parsed = JSON.parse(probeCalls.at(-1)!.input) as {
          type: string;
          pending: Array<{ chatId: string; requestId: string }>;
        };
        const probedChats = parsed.pending.map((row) => row.chatId).sort();
        assert.deepEqual(probedChats, [noisyChat, silentChat].sort());
        assert.notInclude(probedChats, buildChat);

        // Now quiet build exits with code 0 -> wakes immediately with process_completed event!
        const beforeExitCalls = fx.sendTurnCalls.length;
        publishSharedThreadObservation(buildChat, {
          kind: "process.exited",
          processId: "cargo-build",
          label: "cargo build",
          exitCode: 0,
        });
        yield* Effect.yieldNow;
        yield* TestClock.adjust("250 millis");
        assert.equal(fx.sendTurnCalls.length, beforeExitCalls + 1);
        const exitWake = JSON.parse(fx.sendTurnCalls.at(-1)!.input) as {
          type: string;
          pending: Array<{
            chatId: string;
            requestId: string;
            events: Array<{ kind: string; exitCode?: number }>;
          }>;
        };
        assert.equal(exitWake.type, "eventWake");
        assert.equal(exitWake.pending.length, 1);
        assert.equal(exitWake.pending[0]!.chatId, buildChat);
        assert.equal(exitWake.pending[0]!.requestId, buildTurn.turnId);
        assert.equal(exitWake.pending[0]!.events[0]!.kind, "process_completed");
        assert.equal(exitWake.pending[0]!.events[0]!.exitCode, 0);

        // Clean up remaining chats
        fx.delta(
          fx.reply(buildChat, buildTurn.turnId, "final", "Build done") +
            fx.reply(noisyChat, noisyTurn.turnId, "final", "Aborted") +
            fx.reply(silentChat, silentTurn.turnId, "final", "Done"),
        );
        yield* fx.nextOfType("turn.completed");
        yield* fx.nextOfType("turn.completed");
        yield* fx.nextOfType("turn.completed");
      }),
  );

  it.effect(
    "coalesces concurrent process exits and durable receipts across siblings while retaining every requestId and never repeating recorded submissions",
    () =>
      Effect.gen(function* () {
        const fx = yield* makeFakeSharedFixture({ wakeCoalesceMs: 200 });
        const shortChat = ThreadId.make("chat-short");
        const submitChat = ThreadId.make("chat-submitted");
        const questionChat = ThreadId.make("chat-question");

        for (const id of [shortChat, submitChat, questionChat]) {
          yield* fx.adapter.startSession({
            threadId: id,
            provider: ProviderDriverKind.make("codex"),
            runtimeMode: "full-access",
          });
        }
        const shortTurn = yield* fx.adapter.sendTurn({ threadId: shortChat, input: "Short job" });
        const submitTurn = yield* fx.adapter.sendTurn({
          threadId: submitChat,
          input: "Build item",
        });
        const questionTurn = yield* fx.adapter.sendTurn({
          threadId: questionChat,
          input: "Ask owner",
        });
        const beforeBurst = fx.sendTurnCalls.length;

        // Fire three concurrent events inside one coalescing window (including a reordered exit without prior start!).
        publishSharedThreadObservation(shortChat, {
          kind: "process.exited",
          processId: "short-cmd",
          label: "unit test",
          exitCode: 1,
        });
        // Late start after exit MUST be ignored (reordered exit).
        publishSharedThreadObservation(shortChat, {
          kind: "process.started",
          processId: "short-cmd",
          label: "unit test",
        });
        publishSharedThreadObservation(submitChat, {
          kind: "tool.receipt",
          toolName: "vibe_submit_work",
          receiptKind: "recorded_submission",
          receiptId: "sub-123",
          summary: "vibe_submit_work recorded",
        });
        publishSharedThreadObservation(questionChat, {
          kind: "tool.receipt",
          toolName: "ask_user_question",
          receiptKind: "pending_user_input",
          receiptId: "q-456",
          summary: "Waiting for user answer",
        });
        yield* Effect.yieldNow;
        yield* TestClock.adjust("250 millis");

        // All 3 events MUST coalesce into ONE single model wakeup retaining every chatId, requestId, and event!
        assert.equal(fx.sendTurnCalls.length, beforeBurst + 1);
        const wake = JSON.parse(fx.sendTurnCalls.at(-1)!.input) as {
          type: string;
          message: string;
          pending: Array<{
            chatId: string;
            requestId: string;
            events: Array<{ kind: string; receiptId?: string; exitCode?: number }>;
          }>;
        };
        assert.equal(wake.type, "eventWake");
        assert.include(wake.message, "do NOT repeat or re-submit");
        assert.equal(wake.pending.length, 3);
        const byChat = new Map(wake.pending.map((entry) => [entry.chatId, entry]));
        assert.equal(byChat.get(shortChat)?.requestId, shortTurn.turnId);
        assert.equal(byChat.get(shortChat)?.events[0]?.kind, "process_failed");
        assert.equal(byChat.get(submitChat)?.requestId, submitTurn.turnId);
        assert.equal(byChat.get(submitChat)?.events[0]?.kind, "receipt_recorded");
        assert.equal(byChat.get(submitChat)?.events[0]?.receiptId, "sub-123");
        assert.equal(byChat.get(questionChat)?.requestId, questionTurn.turnId);
        assert.equal(byChat.get(questionChat)?.events[0]?.kind, "user_input_needed");
        assert.equal(byChat.get(questionChat)?.events[0]?.receiptId, "q-456");

        // Exactly-once final delivery even if duplicate final lines arrive.
        fx.delta(
          fx.reply(submitChat, submitTurn.turnId, "final", "Submitted\nAGENT_STOP") +
            fx.reply(submitChat, submitTurn.turnId, "final", "Duplicate final\nAGENT_STOP"),
        );
        const firstDone = yield* fx.nextOfType("turn.completed");
        assert.equal(firstDone.threadId, submitChat);
        assert.deepInclude(firstDone.payload, { state: "completed" });
        yield* Effect.yieldNow;
        const leftover = yield* fx.takeAllEmitted();
        const extraCompletes = [...leftover].filter(
          (event) => event.type === "turn.completed" && event.threadId === submitChat,
        );
        assert.equal(extraCompletes.length, 0);
      }),
  );

  it.effect(
    "preserves cancellation, reconnect, native approval decline, user-input guard, and no-delegation hard stop",
    () =>
      Effect.gen(function* () {
        const fx = yield* makeFakeSharedFixture({ wakeCoalesceMs: 100 });
        const chatA = ThreadId.make("chat-a");
        const chatB = ThreadId.make("chat-b");
        yield* fx.adapter.startSession({
          threadId: chatA,
          provider: ProviderDriverKind.make("codex"),
          runtimeMode: "full-access",
        });
        yield* fx.adapter.startSession({
          threadId: chatB,
          provider: ProviderDriverKind.make("codex"),
          runtimeMode: "full-access",
        });
        const turnA = yield* fx.adapter.sendTurn({ threadId: chatA, input: "Task A" });
        const turnB = yield* fx.adapter.sendTurn({ threadId: chatB, input: "Task B" });

        // Reconnect observation preserves pending requests without failing them.
        const hostId = fx.getHostId()!;
        assert.equal(sharedHostOwnsChat(hostId, chatA), true);
        publishSharedHostObservation(hostId, {
          kind: "session.reconnected",
          reason: "Bridge recovered",
        });
        yield* Effect.yieldNow;

        // Native approval and user-input remain strictly guarded in shared mode.
        const currentTurnId = fx.getActiveTurnId();
        fx.emitHost({
          type: "request.opened",
          requestId: "req-1" as never,
          turnId: currentTurnId,
          payload: { requestType: "command_execution_approval" },
        } as never);
        fx.emitHost({
          type: "user-input.requested",
          requestId: "inp-1" as never,
          turnId: currentTurnId,
          payload: { questions: [{ id: "q1", question: "Continue?" }] },
        } as never);
        yield* Effect.yieldNow;
        assert.equal(fx.approvalResponses.length, 1);
        assert.equal(fx.approvalResponses[0]!.decision, "decline");
        assert.equal(fx.userInputResponses.length, 1);

        // Cancel only chatA; chatB continues undisturbed.
        yield* fx.adapter.interruptTurn(chatA, turnA.turnId);
        const cancelled = yield* fx.nextOfType("turn.completed");
        assert.equal(cancelled.threadId, chatA);
        assert.deepInclude(cancelled.payload, { state: "interrupted" });

        // Timeout vs completion race: emit final for chatB right at boundary -> completed once.
        fx.delta(fx.reply(chatB, turnB.turnId, "final", "Finished B"));
        const doneB = yield* fx.nextOfType("turn.completed");
        assert.equal(doneB.threadId, chatB);
        assert.deepInclude(doneB.payload, { state: "completed" });
        yield* TestClock.adjust("600 seconds");
        const postTimeout = yield* fx.takeAllEmitted();
        assert.equal(
          [...postTimeout].filter(
            (event) => event.type === "turn.completed" && event.threadId === chatB,
          ).length,
          0,
        );

        // Hard stop on subagent/delegation attempt.
        const chatC = ThreadId.make("chat-c");
        yield* fx.adapter.startSession({
          threadId: chatC,
          provider: ProviderDriverKind.make("codex"),
          runtimeMode: "full-access",
        });
        yield* fx.adapter.sendTurn({ threadId: chatC, input: "Task C" });
        fx.emitHost({
          type: "task.started",
          turnId: fx.getActiveTurnId(),
          payload: { taskId: "sub-1", taskType: "local_agent" },
        } as never);
        const stoppedC = yield* fx.nextOfType("turn.completed");
        assert.equal(stoppedC.threadId, chatC);
        assert.deepInclude(stoppedC.payload, { state: "failed" });
        clearSharedHost(hostId);
      }),
  );

  it("handles real log-file offset advancement, rotation, truncation, noise filtering, and deterministic watcher disposal", async () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-shared-log-"));
    const logPath = NodePath.join(tmpDir, "build.log");
    const rotatedPath = NodePath.join(tmpDir, "build.log.1");
    const monitor = new SharedRequestMonitor();
    const chatId = ThreadId.make("chat-log");
    const reqId = TurnId.make("req-log");
    const observed: Array<{ offset: number; rotated?: boolean | undefined; meaningful: boolean }> =
      [];

    try {
      NodeFS.writeFileSync(logPath, "2026-12-19T00:00:00Z Compiling module A\n", "utf8");
      monitor.registerRequest(chatId, reqId, 1_000);
      monitor.attachLogFileWatcher(chatId, logPath, {
        sourceId: "build-log",
        pollIntervalMs: 50,
        startFromBeginning: true,
        onObservation: (obs) => {
          if (obs.kind === "log.advanced") {
            observed.push({
              offset: obs.offset,
              rotated: obs.rotated,
              meaningful: obs.meaningful,
            });
            monitor.observe(chatId, obs, 1_500);
          }
        },
      });
      assert.equal(monitor.activeWatcherCount(), 1);
      assert.equal(observed.length, 1);
      assert.equal(observed[0]!.meaningful, true);

      // Append heartbeat-only noise -> meaningful must be false!
      NodeFS.appendFileSync(logPath, "2026-12-19T00:00:05Z still waiting...\n...\n", "utf8");
      monitor.drainLogWatchers(chatId, (obs) => {
        if (obs.kind === "log.advanced") {
          observed.push({
            offset: obs.offset,
            rotated: obs.rotated,
            meaningful: obs.meaningful,
          });
        }
      });
      assert.equal(observed.at(-1)!.meaningful, false);

      // Rotate file (rename old, create new inode) -> rotated === true and offset resets!
      NodeFS.renameSync(logPath, rotatedPath);
      NodeFS.writeFileSync(logPath, "Compiling module B\n", "utf8");
      monitor.drainLogWatchers(chatId, (obs) => {
        if (obs.kind === "log.advanced") {
          observed.push({
            offset: obs.offset,
            rotated: obs.rotated,
            meaningful: obs.meaningful,
          });
        }
      });
      assert.equal(observed.at(-1)!.rotated, true);
      assert.equal(observed.at(-1)!.meaningful, true);
      assert.equal(observed.at(-1)!.offset, Buffer.byteLength("Compiling module B\n", "utf8"));

      // Truncate in-place (size < offset) -> rotated === true!
      NodeFS.writeFileSync(logPath, "Done!\n", "utf8");
      monitor.drainLogWatchers(chatId, (obs) => {
        if (obs.kind === "log.advanced") {
          observed.push({
            offset: obs.offset,
            rotated: obs.rotated,
            meaningful: obs.meaningful,
          });
        }
      });
      assert.equal(observed.at(-1)!.rotated, true);
      assert.equal(observed.at(-1)!.meaningful, true);

      // Noise classifier sanity check.
      assert.equal(
        normalizeLogChunkForLiveness("2026-12-19 07:00:00 still running\n50%\n").meaningful,
        false,
      );
      assert.equal(
        normalizeLogChunkForLiveness("error TS2304: Cannot find name 'foo'").meaningful,
        true,
      );

      // Deterministic watcher disposal on unregister.
      monitor.unregisterRequest(chatId, reqId);
      assert.equal(monitor.activeWatcherCount(), 0);
    } finally {
      monitor.disposeAll();
      assert.equal(monitor.activeWatcherCount(), 0);
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.effect(
    "delivers queued local events on turn-boundary missingReplies for providers without live steering",
    () =>
      Effect.gen(function* () {
        const fx = yield* makeFakeSharedFixture({
          liveSteering: "unsupported",
          wakeCoalesceMs: 100,
        });
        const chatA = ThreadId.make("chat-nonsteer-a");
        yield* fx.adapter.startSession({
          threadId: chatA,
          provider: ProviderDriverKind.make("codex"),
          runtimeMode: "full-access",
        });
        const turnA = yield* fx.adapter.sendTurn({ threadId: chatA, input: "Work A" });
        const beforeEvents = fx.sendTurnCalls.length;

        // Observe a durable receipt while the non-live-steering provider turn is active:
        // must NOT trigger an unsupported liveSteer sendTurn mid-turn.
        publishSharedThreadObservation(chatA, {
          kind: "tool.receipt",
          toolName: "vibe_submit_work",
          receiptKind: "recorded_submission",
          receiptId: "nonsteer-sub-1",
          summary: "vibe_submit_work recorded",
        });
        yield* Effect.yieldNow;
        yield* TestClock.adjust("500 millis");
        assert.equal(fx.sendTurnCalls.length, beforeEvents);

        // When the native turn ends without a final for chatA, requestMissingReplies carries the queued local event!
        fx.emitHost({
          type: "turn.completed",
          turnId: fx.getActiveTurnId(),
          payload: { state: "completed" },
        } as never);
        yield* Effect.yieldNow;
        assert.equal(fx.sendTurnCalls.length, beforeEvents + 1);
        const recovery = JSON.parse(fx.sendTurnCalls.at(-1)!.input) as {
          type: string;
          pending: Array<{
            chatId: string;
            requestId: string;
            events?: Array<{ kind: string; receiptId?: string }>;
          }>;
        };
        assert.equal(recovery.type, "missingReplies");
        assert.equal(recovery.pending[0]?.chatId, chatA);
        assert.equal(recovery.pending[0]?.requestId, turnA.turnId);
        assert.equal(recovery.pending[0]?.events?.[0]?.kind, "receipt_recorded");
        assert.equal(recovery.pending[0]?.events?.[0]?.receiptId, "nonsteer-sub-1");

        // Close cleanly.
        fx.delta(fx.reply(chatA, turnA.turnId, "final", "Submitted\nAGENT_STOP"));
        const done = yield* fx.nextOfType("turn.completed");
        assert.equal(done.threadId, chatA);
      }),
  );

  it("flushes complete JSON frames on content.delta without waiting for a trailing newline or item close", () => {
    const reader = sharedReplyReader();
    const chatA = ThreadId.make("chat-eager-a");
    const chatB = ThreadId.make("chat-eager-b");
    const reqA = TurnId.make("req-eager-a");
    const reqB = TurnId.make("req-eager-b");
    let seq = 0;
    const makeDelta = (delta: string): ProviderRuntimeEvent =>
      ({
        eventId: EventId.make(`evt-eager-${++seq}`),
        provider: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        threadId: ThreadId.make("solla-shared:eager-host"),
        turnId: TurnId.make("native-eager-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        type: "content.delta",
        payload: { streamKind: "assistant_text", delta },
      }) as ProviderRuntimeEvent;

    // Split a single-line JSON frame containing braces inside its string value
    // across chunks, with no trailing newline.
    assert.deepStrictEqual(
      reader.read(
        makeDelta(`{"chatId":"${chatA}","requestId":"${reqA}","type":"update","text":"a}`),
      ),
      [],
    );
    assert.deepStrictEqual(reader.read(makeDelta(`b {c}"}`)), [
      { chatId: chatA, requestId: reqA, type: "update", text: "a}b {c}" },
    ]);

    // Subsequent newline, item.completed, and turn.completed must not duplicate the frame.
    assert.deepStrictEqual(reader.read(makeDelta("\n")), []);
    assert.deepStrictEqual(
      reader.read({
        ...makeDelta(""),
        type: "item.completed",
        payload: { itemType: "assistant_message", status: "completed" },
      } as ProviderRuntimeEvent),
      [],
    );

    // Concatenated JSON frames without a newline emit both immediately.
    const concatFrames = reader.read(
      makeDelta(
        `${JSON.stringify({ chatId: chatA, requestId: reqA, type: "update", text: "first" })}${JSON.stringify({ chatId: chatB, requestId: reqB, type: "final", text: "second" })}`,
      ),
    );
    assert.deepStrictEqual(concatFrames, [
      { chatId: chatA, requestId: reqA, type: "update", text: "first" },
      { chatId: chatB, requestId: reqB, type: "final", text: "second" },
    ]);

    // Pretty-printed multi-line JSON without a trailing newline emits on closing brace.
    assert.deepStrictEqual(
      reader.read(
        makeDelta(
          `{\n  "chatId": "${chatA}",\n  "requestId": "${reqA}",\n  "type": "final",\n  "text": "multiline"\n`,
        ),
      ),
      [],
    );
    assert.deepStrictEqual(reader.read(makeDelta("}")), [
      { chatId: chatA, requestId: reqA, type: "final", text: "multiline" },
    ]);
    assert.deepStrictEqual(
      reader.read({
        ...makeDelta(""),
        type: "turn.completed",
        payload: { state: "completed" },
      } as ProviderRuntimeEvent),
      [],
    );
  });

  it.effect(
    "delivers a newline-free update immediately and resets the shared stall timer while waiting on background work",
    () =>
      Effect.gen(function* () {
        const fx = yield* makeFakeSharedFixture({ wakeCoalesceMs: 100 });
        const chatA = ThreadId.make("chat-bg-wait-no-nl");
        yield* fx.adapter.startSession({
          threadId: chatA,
          provider: ProviderDriverKind.make("codex"),
          runtimeMode: "full-access",
        });
        const turnA = yield* fx.adapter.sendTurn({ threadId: chatA, input: "Deploy release" });
        fx.delta(fx.reply(chatA, turnA.turnId, "update", "Applied fixes; running tests."));
        const firstDelta = yield* fx.nextOfType("content.delta");
        assert.equal(firstDelta.threadId, chatA);
        if (firstDelta.type === "content.delta") {
          assert.equal(firstDelta.payload.delta, "Applied fixes; running tests.");
        }

        // Advance 7m30s in 30s monitor ticks (firing the statusCheck probes, still
        // within the 10m hard timeout) and emit a complete JSON update WITHOUT a
        // trailing newline and WITHOUT closing the assistant item (simulating a
        // model pausing to wait on a background task).
        for (let step = 0; step < 15; step += 1) {
          yield* TestClock.adjust("30 seconds");
          yield* Effect.yieldNow;
        }
        fx.delta(
          JSON.stringify({
            chatId: chatA,
            requestId: turnA.turnId,
            type: "update",
            text: "Committed fixes and watching the release workflow now.",
          }),
        );
        const immediate = yield* fx.nextOfType("content.delta");
        assert.equal(immediate.threadId, chatA);
        if (immediate.type === "content.delta") {
          assert.equal(
            immediate.payload.delta,
            "Committed fixes and watching the release workflow now.",
          );
        }

        // Advance another 5 minutes in 30s monitor ticks (12m30s total, past the
        // original 10m hard timeout from t=0, but only 5m since the newline-free
        // update at t=7m30s): the turn must NOT fail with a stall timeout.
        yield* fx.takeAllEmitted();
        for (let step = 0; step < 10; step += 1) {
          yield* TestClock.adjust("30 seconds");
          yield* Effect.yieldNow;
        }
        const afterWait = yield* fx.takeAllEmitted();
        assert.isFalse(
          afterWait.some((event) => event.threadId === chatA && event.type === "turn.completed"),
        );

        // A newline-free final also completes the chat immediately and does not
        // duplicate when the host later closes the assistant item.
        fx.delta(
          JSON.stringify({
            chatId: chatA,
            requestId: turnA.turnId,
            type: "final",
            text: "Release green.\nAGENT_STOP",
          }),
        );
        const finalDelta = yield* fx.nextOfType("content.delta");
        assert.equal(finalDelta.threadId, chatA);
        const done = yield* fx.nextOfType("turn.completed");
        assert.equal(done.threadId, chatA);
        if (done.type === "turn.completed") {
          assert.equal(done.payload.state, "completed");
        }
        yield* fx.takeAllEmitted();
        fx.emitHost({
          type: "item.completed",
          turnId: fx.getActiveTurnId(),
          payload: { itemType: "assistant_message", status: "completed" },
        } as never);
        yield* TestClock.adjust("1 seconds");
        yield* Effect.yieldNow;
        const trailing = yield* fx.takeAllEmitted();
        assert.isFalse(
          trailing.some((event) => event.threadId === chatA && event.type === "content.delta"),
        );
      }),
  );
});
