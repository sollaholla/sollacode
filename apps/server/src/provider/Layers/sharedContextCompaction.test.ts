// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off - Protocol JSON envelope assertions and temp image files for shared context compaction tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  EventId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeItemId,
  ThreadId,
  TurnId,
  type ChatImageAttachment,
  type ProviderRuntimeEvent,
  type ProviderSendTurnInput,
  type ProviderSession,
} from "@t3tools/contracts";
import { assert, describe, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePathPlatform from "@effect/platform-node/NodePath";
import type { ProviderAdapterError } from "../Errors.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import {
  getSharedRequestContext,
  recordSharedRequestReceipt,
  updateSharedRequestContext,
} from "../sharedConversationRegistry.ts";
import { makeSharedConversation, type SharedConversationOptions } from "./sharedConversation.ts";
import { visualReminder, noteVisualProgress, visualEvidence } from "../sharedVisualProgress.ts";
import { isSharedHost, sharedWaitMessage } from "./sharedConversationProtocol.ts";

type Adapter = ProviderAdapterShape<ProviderAdapterError>;

function makeHarness(
  options?: SharedConversationOptions & {
    readonly withCompactionMethods?: boolean;
    readonly storage?: {
      attachmentsDir: string;
      fileSystem: FileSystem.FileSystem;
      path: Path.Path;
    };
  },
) {
  return Effect.gen(function* () {
    const provider = ProviderDriverKind.make("codex");
    const instanceId = ProviderInstanceId.make("inst-shared-compact");
    const nativeEvents = yield* Queue.unbounded<ProviderRuntimeEvent>();
    const sessions = new Map<ThreadId, ProviderSession>();
    let hostId: ThreadId | undefined;
    let hostTurnSeq = 0;
    let activeHostTurnId: TurnId | undefined;
    let eventSeq = 0;
    let failNextSendTurn = false;

    const sendTurnCalls: Array<ProviderSendTurnInput> = [];
    const startSessionCalls: Array<Parameters<Adapter["startSession"]>[0]> = [];
    const compactHistoryCalls: Array<ThreadId> = [];
    const compactIdleCalls: Array<ThreadId> = [];
    const respondToRequestCalls: Array<[ThreadId, string, string]> = [];
    const respondToUserInputCalls: Array<[ThreadId, string, Record<string, string>]> = [];

    const native: Adapter = {
      provider,
      capabilities: {
        sessionModelSwitch: "in-session",
        liveSteering: "native",
        messageDeliveryReceipts: false,
      },
      startSession: vi.fn((input) =>
        Effect.sync(() => {
          startSessionCalls.push(input);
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
        if (failNextSendTurn) {
          failNextSendTurn = false;
          return Effect.fail({
            _tag: "ProviderAdapterRequestError",
            provider,
            method: "sendTurn",
            detail: "Simulated transient host delivery failure",
          } as unknown as ProviderAdapterError);
        }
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
      respondToRequest: vi.fn((threadId, requestId, decision) => {
        respondToRequestCalls.push([threadId, requestId, decision]);
        return Effect.void;
      }),
      respondToUserInput: vi.fn((threadId, requestId, answers) => {
        respondToUserInputCalls.push([threadId, requestId, answers]);
        return Effect.void;
      }),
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
      ...(options?.withCompactionMethods
        ? {
            compactSessionHistory: vi.fn((threadId: ThreadId) => {
              compactHistoryCalls.push(threadId);
              return Effect.succeed(true);
            }),
            compactIdleSession: vi.fn((threadId: ThreadId) => {
              compactIdleCalls.push(threadId);
              return Effect.succeed(true);
            }),
          }
        : {}),
      streamEvents: Stream.fromQueue(nativeEvents),
    };

    const adapter = yield* makeSharedConversation(
      native,
      instanceId,
      "/",
      Effect.succeed(true),
      options?.storage,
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

    const emitHostEvent = (
      type: ProviderRuntimeEvent["type"],
      payload: Record<string, unknown>,
      extra?: Partial<ProviderRuntimeEvent>,
    ) =>
      Effect.gen(function* () {
        if (!hostId) throw new Error("No active shared host session");
        eventSeq += 1;
        yield* Queue.offer(nativeEvents, {
          eventId: EventId.make(`evt-${eventSeq}`),
          provider,
          providerInstanceId: instanceId,
          threadId: hostId,
          turnId: activeHostTurnId ?? TurnId.make(`host-turn-${hostTurnSeq}`),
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
      type: "working" | "waiting" | "update" | "final",
      text?: string,
    ) =>
      emitHostEvent("content.delta", {
        streamKind: "assistant_text",
        delta: `${JSON.stringify({ chatId, requestId, type, ...(text !== undefined ? { text } : {}) })}\n`,
      });

    const lastEnvelope = () =>
      JSON.parse(sendTurnCalls.at(-1)?.input ?? "{}") as Record<string, unknown>;
    const envelopeAt = (index: number) =>
      JSON.parse(sendTurnCalls[index]?.input ?? "{}") as Record<string, unknown>;

    return {
      adapter,
      native,
      emitted,
      sendTurnCalls,
      startSessionCalls,
      compactHistoryCalls,
      compactIdleCalls,
      respondToRequestCalls,
      respondToUserInputCalls,
      getHostId: () => hostId,
      setFailNextSendTurn: () => {
        failNextSendTurn = true;
      },
      emitHostEvent,
      emitReply,
      lastEnvelope,
      envelopeAt,
    };
  });
}

describe("sharedContextCompaction", () => {
  it.effect("closes chart metadata work without a visual continuation", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const threadId = ThreadId.make("chart-api");
      yield* h.adapter.startSession({ threadId, cwd: "/workspace", runtimeMode: "full-access" });
      const { turnId } = yield* h.adapter.sendTurn({
        threadId,
        input: "Fix the chart metadata API. Server code only.",
      });
      assert.isTrue(
        visualEvidence(getSharedRequestContext(threadId)!, "Rendered the updated chart."),
      );
      const final = "Fixed the chart metadata API. The endpoint now rejects empty IDs.";
      yield* h.emitReply(threadId, turnId, "final", final);
      yield* h.emitHostEvent("turn.completed", { state: "completed" });
      assert.isUndefined(getSharedRequestContext(threadId));
      assert.equal(h.sendTurnCalls.length, 1);
      assert.isTrue(
        h.emitted.some(
          (event) =>
            event.threadId === threadId &&
            event.type === "content.delta" &&
            event.payload.delta === final,
        ),
      );
    }).pipe(Effect.scoped),
  );
  it.effect(
    "uses visual intent for previews and does not trap unavailable tools or re-arm a delivered request",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const threadId = ThreadId.make("ordinary");
        yield* h.adapter.startSession({ threadId, cwd: "/workspace", runtimeMode: "full-access" });
        const { turnId } = yield* h.adapter.sendTurn({ threadId, input: "Fix image metadata API" });
        assert.isFalse(visualEvidence(getSharedRequestContext(threadId)!));
        yield* h.adapter.sendTurn({ threadId, input: "Now design a dashboard" });
        assert.isTrue(visualEvidence(getSharedRequestContext(threadId)!));
        yield* h.emitReply(
          threadId,
          turnId,
          "final",
          "Rendered the dashboard. display_image is unavailable.",
        );
        assert.isUndefined(getSharedRequestContext(threadId));
        const next = yield* h.adapter.sendTurn({ threadId, input: "Create a chart" });
        noteVisualProgress(threadId, turnId, "displayed", 2, "old");
        assert.deepEqual(getSharedRequestContext(threadId)?.receipts, []);
        noteVisualProgress(threadId, next.turnId, "displayed", 3, "posted");
        for (let i = 0; i < 12; i++)
          recordSharedRequestReceipt(threadId, next.turnId, {
            kind: "progress_note",
            toolName: "progress",
            receiptId: String(i),
            summary: "step",
            recordedAt: i + 4,
          });
        yield* h.emitReply(threadId, next.turnId, "final", "Rendered a chart.");
        assert.isUndefined(getSharedRequestContext(threadId));
      }).pipe(Effect.scoped),
  );
  it.effect(
    "reminds only the ordinary chat with visual evidence once across follow-ups and failed delivery",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const a = ThreadId.make("visual-a"),
          b = ThreadId.make("visual-ab");
        for (const threadId of [a, b])
          yield* h.adapter.startSession({
            threadId,
            cwd: "/workspace/" + threadId,
            runtimeMode: "full-access",
          });
        const ta = yield* h.adapter.sendTurn({ threadId: a, input: "Redesign the dashboard" });
        assert.include(String(h.lastEnvelope().protocol), "first meaningful result");
        const tb = yield* h.adapter.sendTurn({ threadId: b, input: "Fix image upload API" });
        yield* h.emitReply(a, tb.turnId, "update", "Rendered the dashboard.");
        assert.deepEqual(getSharedRequestContext(a)?.receipts, []);
        yield* h.emitReply(a, ta.turnId, "update", "Rendered the dashboard.");
        yield* h.adapter.sendTurn({ threadId: a, input: "Use shorter labels." });
        assert.include(
          JSON.stringify(h.lastEnvelope().activeContext),
          "Inline delivery unconfirmed",
        );
        yield* h.emitReply(b, tb.turnId, "final", "Fixed image metadata validation.");
        yield* h.emitReply(a, ta.turnId, "final", "Screenshot saved locally.");
        assert.isUndefined(getSharedRequestContext(b));
        assert.isDefined(getSharedRequestContext(a));
        yield* h.emitHostEvent("turn.completed", { state: "completed" });
        const repair = h.lastEnvelope();
        assert.equal(repair.type, "missingReplies");
        assert.deepEqual(repair.pending, [{ chatId: a, requestId: ta.turnId, visualReminder }]);
        assert.include(JSON.stringify(repair.pending), "display_image");
        assert.notInclude(String(repair.message), "Never replay");
        yield* h.emitReply(a, ta.turnId, "update", "Captured another screenshot.");
        yield* h.emitReply(
          a,
          ta.turnId,
          "final",
          "Inline post failed. The updated dashboard is saved.",
        );
        assert.isUndefined(getSharedRequestContext(a));
        assert.isFalse(
          h.emitted.some(
            (e) => e.type === "content.delta" && e.payload.delta === "Screenshot saved locally.",
          ),
        );
      }).pipe(Effect.scoped),
  );
  it.effect("does not interrupt opt-outs, pending decisions, recorded submissions or a stop", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      for (const kind of ["no images", "pending_approval", "recorded_submission", "AGENT_STOP"]) {
        const threadId = ThreadId.make("chat-" + kind);
        yield* h.adapter.startSession({ threadId, cwd: "/workspace", runtimeMode: "full-access" });
        const { turnId } = yield* h.adapter.sendTurn({
          threadId,
          input: kind === "no images" ? "Fix layout, no images" : "Fix layout",
        });
        if (kind.includes("_") && kind !== "AGENT_STOP")
          recordSharedRequestReceipt(threadId, turnId, {
            kind,
            toolName: "example",
            receiptId: "1",
            summary: "recorded",
            recordedAt: 1,
          });
        yield* h.emitReply(threadId, turnId, "final", "Updated the layout. " + kind);
        assert.isUndefined(getSharedRequestContext(threadId));
      }
    }).pipe(Effect.scoped),
  );
  it.effect(
    "installs stable rules once per confirmed host session and sends compact deltas thereafter",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const chatA = ThreadId.make("chat-alpha");
        const chatB = ThreadId.make("chat-beta");
        const reviewChat = ThreadId.make("vibe-review:item-1");

        yield* h.adapter.startSession({
          threadId: chatA,
          cwd: "/workspace/a",
          runtimeMode: "full-access",
        });
        yield* h.adapter.startSession({
          threadId: chatB,
          cwd: "/workspace/b",
          runtimeMode: "full-access",
        });
        yield* h.adapter.startSession({
          threadId: reviewChat,
          cwd: "/workspace/review",
          runtimeMode: "full-access",
        });

        // 1. Fresh host session installs full base protocol.
        const turnA = yield* h.adapter.sendTurn({
          threadId: chatA,
          input: "Implement pagination.\nConstraint: never change public exports.",
        });
        const env0 = h.envelopeAt(0);
        assert.isString(env0.protocol);
        assert.isString(env0.policyVersion);
        assert.equal(env0.protocolReason, "fresh_session");
        assert.notInclude(String(env0.protocol), "independent Vibe reviewer");

        // 2. Host confirms receipt via an addressed reply.
        yield* h.emitReply(chatA, turnA.turnId, "working");

        // 3. Subsequent chat on the confirmed host session omits full protocol and sends protocolRef.
        const turnB = yield* h.adapter.sendTurn({
          threadId: chatB,
          input: "Add dark-mode toggle.",
        });
        const env1 = h.envelopeAt(1);
        assert.isUndefined(env1.protocol);
        assert.equal(env1.protocolRef, env0.policyVersion);
        assert.isUndefined(env1.reviewProtocol);
        assert.equal(env1.workingDirectory, "/workspace/b");

        // 4. First review chat on confirmed host session sends ONLY the reviewProtocol delta.
        const turnRev = yield* h.adapter.sendTurn({
          threadId: reviewChat,
          input: "Grade commit abc123.",
        });
        const env2 = h.envelopeAt(2);
        assert.isUndefined(env2.protocol);
        assert.equal(env2.protocolRef, env0.policyVersion);
        assert.include(String(env2.reviewProtocol), "independent Vibe reviewer");

        // Confirm review reply, then send a review follow-up: neither base nor review rules repeat.
        yield* h.emitReply(reviewChat, turnRev.turnId, "working");
        yield* h.adapter.sendTurn({
          threadId: reviewChat,
          input: "Check security findings too.",
        });
        const env3 = h.envelopeAt(3);
        assert.isUndefined(env3.protocol);
        assert.isUndefined(env3.reviewProtocol);
        assert.equal(env3.protocolRef, env0.policyVersion);
        assert.equal(env3.type, "followUp");
        assert.deepInclude(env3.activeContext as Record<string, unknown>, {
          chatId: reviewChat,
          requestId: turnRev.turnId,
          workingDirectory: "/workspace/review",
          originalIntent: "Grade commit abc123.",
        });

        // Cleanup turns cleanly.
        yield* h.emitReply(chatA, turnA.turnId, "final", "Done A");
        yield* h.emitReply(chatB, turnB.turnId, "final", "Done B");
        yield* h.emitReply(reviewChat, turnRev.turnId, "final", "Graded");
      }),
  );

  it.effect(
    "reinstalls rules after restart, policy/tool change, provider/model switch, compaction, and uncertain delivery",
    () =>
      Effect.gen(function* () {
        let policyEpoch = "tools-v1";
        const h = yield* makeHarness({
          policyDigest: () => policyEpoch,
          withCompactionMethods: true,
        });
        const chat = ThreadId.make("chat-resilient");

        yield* h.adapter.startSession({
          threadId: chat,
          cwd: "/workspace/resilient",
          runtimeMode: "full-access",
          modelSelection: {
            instanceId: ProviderInstanceId.make("inst-shared-compact"),
            model: "gpt-5.4",
          },
        });

        // Confirm initial host session.
        const t1 = yield* h.adapter.sendTurn({ threadId: chat, input: "Task 1" });
        yield* h.emitReply(chat, t1.turnId, "final", "Finished 1");

        // A. Policy/tool digest change triggers full reinstall.
        policyEpoch = "tools-v2-added-vibe-resource";
        const t2 = yield* h.adapter.sendTurn({ threadId: chat, input: "Task 2" });
        const envPolicy = h.lastEnvelope();
        assert.isString(envPolicy.protocol);
        assert.equal(envPolicy.protocolReason, "policy_or_tool_change");
        assert.notEqual(envPolicy.policyVersion, h.envelopeAt(0).policyVersion);
        yield* h.emitReply(chat, t2.turnId, "final", "Finished 2");

        // B. Compaction via runtime event (`thread.state.changed` -> `compacted`) triggers reinstall.
        yield* h.emitHostEvent("thread.state.changed", { state: "compacted" });
        const t3 = yield* h.adapter.sendTurn({ threadId: chat, input: "Task 3" });
        assert.isString(h.lastEnvelope().protocol);
        assert.equal(h.lastEnvelope().protocolReason, "compaction");
        yield* h.emitReply(chat, t3.turnId, "final", "Finished 3");

        // C. Compaction via adapter `compactSessionHistory` delegates to host & triggers reinstall.
        const compacted = yield* h.adapter.compactSessionHistory!(chat);
        assert.isTrue(compacted);
        assert.equal(h.compactHistoryCalls.length, 1);
        assert.isTrue(isSharedHost(h.compactHistoryCalls[0]!));
        const t4 = yield* h.adapter.sendTurn({ threadId: chat, input: "Task 4" });
        assert.isString(h.lastEnvelope().protocol);
        assert.equal(h.lastEnvelope().protocolReason, "compaction");
        yield* h.emitReply(chat, t4.turnId, "final", "Finished 4");

        // D. Compaction via `item.completed` (`context_compaction`) triggers reinstall.
        yield* h.emitHostEvent("item.completed", {
          itemType: "context_compaction",
          status: "completed",
        });
        const t5 = yield* h.adapter.sendTurn({ threadId: chat, input: "Task 5" });
        assert.isString(h.lastEnvelope().protocol);
        assert.equal(h.lastEnvelope().protocolReason, "compaction");
        yield* h.emitReply(chat, t5.turnId, "final", "Finished 5");

        // E. Uncertain delivery (`sendTurn` failure) forces reinstall on retry.
        h.setFailNextSendTurn();
        const failedSend = yield* h.adapter
          .sendTurn({ threadId: chat, input: "Task 6 (fails)" })
          .pipe(Effect.result);
        assert.equal(failedSend._tag, "Failure");
        const t6 = yield* h.adapter.sendTurn({ threadId: chat, input: "Task 6 (retry)" });
        assert.isString(h.lastEnvelope().protocol);
        assert.equal(h.lastEnvelope().protocolReason, "unconfirmed_delivery");
        yield* h.emitReply(chat, t6.turnId, "final", "Finished 6");

        // F. Model / provider switch retires old host and reinstalls rules on replacement host.
        const startOnMini = h.adapter.startSession({
          threadId: chat,
          cwd: "/workspace/resilient",
          runtimeMode: "full-access",
          modelSelection: {
            instanceId: ProviderInstanceId.make("inst-shared-compact"),
            model: "gpt-5.4-mini",
          },
        });
        yield* startOnMini;
        const t7 = yield* h.adapter.sendTurn({ threadId: chat, input: "Task 7" });
        assert.isString(h.lastEnvelope().protocol);
        assert.equal(h.lastEnvelope().protocolReason, "provider_or_model_switch");
        yield* h.emitReply(chat, t7.turnId, "final", "Finished 7");

        // G. Host restart (`session.exited`) lets the chat go, since its history went with the
        // host. Reopened by the server, it gets a full reinstall.
        yield* h.emitHostEvent("session.exited", { reason: "restarted", exitKind: "error" });
        assert.isFalse(yield* h.adapter.hasSession(chat));
        yield* startOnMini;
        const t8 = yield* h.adapter.sendTurn({ threadId: chat, input: "Task 8" });
        assert.isString(h.lastEnvelope().protocol);
        assert.equal(h.lastEnvelope().protocolReason, "restart");
        yield* h.emitReply(chat, t8.turnId, "final", "Finished 8");
      }),
  );

  it.effect(
    "isolates interleaved follow-ups, cancellation, identical-looking IDs, approvals, and removes completed context",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        // Deliberately tricky prefix/suffix-overlapping IDs.
        const id1 = ThreadId.make("vibe-item:abc12345:1");
        const id10 = ThreadId.make("vibe-item:abc12345:10");
        const id1Copy = ThreadId.make("vibe-item:abc12345:1-copy");

        yield* h.adapter.startSession({ threadId: id1, cwd: "/wt/1", runtimeMode: "full-access" });
        yield* h.adapter.startSession({
          threadId: id10,
          cwd: "/wt/10",
          runtimeMode: "full-access",
        });
        yield* h.adapter.startSession({
          threadId: id1Copy,
          cwd: "/wt/1-copy",
          runtimeMode: "full-access",
        });

        const t1 = yield* h.adapter.sendTurn({ threadId: id1, input: "Build feature 1" });
        yield* h.emitReply(id1, t1.turnId, "working");
        const t10 = yield* h.adapter.sendTurn({
          threadId: id10,
          input: "Build feature 10.\nMust keep lockfile untouched.",
        });
        const t1Copy = yield* h.adapter.sendTurn({
          threadId: id1Copy,
          input: "Build feature 1-copy.",
        });

        // Interleaved follow-ups to id10 and id1Copy.
        yield* h.adapter.sendTurn({ threadId: id10, input: "Steer 10: add unit tests" });
        yield* h.adapter.sendTurn({ threadId: id1Copy, input: "Steer 1-copy: add docs" });

        // Cancel id1 ONLY: id10 and id1Copy remain intact and active.
        yield* h.adapter.interruptTurn(id1, t1.turnId);
        const cancelEnv = h.lastEnvelope();
        assert.equal(cancelEnv.type, "cancel");
        assert.equal(cancelEnv.chatId, id1);
        assert.equal(cancelEnv.requestId, t1.turnId);
        assert.isUndefined(getSharedRequestContext(id1));
        assert.isDefined(getSharedRequestContext(id10, t10.turnId));
        assert.isDefined(getSharedRequestContext(id1Copy, t1Copy.turnId));

        // Complete id1Copy while id10 stays open; also test native approval & user-input isolation.
        yield* h.emitHostEvent(
          "request.opened",
          { requestType: "command_execution_approval" },
          { requestId: "req-host-1" as unknown as ProviderRuntimeEvent["requestId"] },
        );
        yield* h.emitHostEvent(
          "user-input.requested",
          { questions: [{ id: "q1" }] },
          { requestId: "ui-host-1" as unknown as ProviderRuntimeEvent["requestId"] },
        );
        assert.deepEqual(h.respondToRequestCalls[0], [h.getHostId()!, "req-host-1", "decline"]);
        assert.deepEqual(h.respondToUserInputCalls[0], [
          h.getHostId()!,
          "ui-host-1",
          { q1: sharedWaitMessage },
        ]);

        // Complete id1Copy, then end host turn to trigger recovery for id10 ONLY.
        yield* h.emitReply(id1Copy, t1Copy.turnId, "final", "Completed 1-copy");
        assert.isUndefined(getSharedRequestContext(id1Copy));

        // Verify completed chat's history was delivered to its own stream.
        assert.isTrue(
          h.emitted.some(
            (evt) =>
              evt.threadId === id1Copy &&
              evt.type === "content.delta" &&
              evt.payload.delta === "Completed 1-copy",
          ),
        );

        // End host turn: missingReplies MUST contain ONLY id10, never cancelled id1 or completed id1Copy!
        yield* h.emitHostEvent("turn.completed", { state: "completed" });
        const recovery = h.lastEnvelope();
        assert.equal(recovery.type, "missingReplies");
        const pending = recovery.pending as ReadonlyArray<Record<string, unknown>>;
        assert.deepEqual(pending, [{ chatId: id10, requestId: t10.turnId }]);
        const activeRecords = recovery.activeRecords as ReadonlyArray<Record<string, unknown>>;
        assert.equal(activeRecords.length, 1);
        assert.equal(activeRecords[0]!.chatId, id10);
        assert.equal(activeRecords[0]!.requestId, t10.turnId);
        assert.equal(activeRecords[0]!.workingDirectory, "/wt/10");
        assert.deepEqual(activeRecords[0]!.latestSteering, ["Steer 10: add unit tests"]);
        assert.deepEqual(activeRecords[0]!.constraints, ["Must keep lockfile untouched."]);
        assert.notInclude(JSON.stringify(recovery), "Build feature 1-copy");
        assert.notInclude(JSON.stringify(recovery), 'Build feature 1"');

        // Subagent creation still stops and fails outstanding requests immediately.
        yield* h.emitHostEvent("task.started", { taskType: "local_agent" });
        assert.isTrue(
          h.emitted.some(
            (evt) =>
              evt.threadId === id10 &&
              evt.type === "turn.completed" &&
              evt.payload.state === "failed" &&
              String(evt.payload.errorMessage).includes("subagent"),
          ),
        );
      }),
  );

  it.effect("preserves image display ordering across follow-ups and recovery", () =>
    Effect.gen(function* () {
      const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "solla-shared-img-"));
      try {
        const makeImage = (id: string, name: string, bytes: string): ChatImageAttachment => {
          const filePath = NodePath.join(tmpDir, `${id}.png`);
          NodeFS.writeFileSync(filePath, bytes);
          return {
            type: "image",
            id,
            name,
            mimeType: "image/png",
            sizeBytes: Buffer.byteLength(bytes),
          };
        };
        const img1 = makeImage("att-001", "before.png", "PNG-ONE");
        const img2 = makeImage("att-002", "after.png", "PNG-TWO-2");
        const img3 = makeImage("att-003", "zoom.png", "PNG-THREE-33");

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const h = yield* makeHarness({
          storage: { attachmentsDir: tmpDir, fileSystem: fs, path },
        });
        const chat = ThreadId.make("chat-images");
        yield* h.adapter.startSession({
          threadId: chat,
          cwd: "/workspace/ui",
          runtimeMode: "full-access",
        });

        const t = yield* h.adapter.sendTurn({
          threadId: chat,
          input: "Compare before and after screenshots.",
          messageId: MessageId.make("msg-1"),
          attachments: [img1, img2],
          imageMessageIds: [MessageId.make("msg-1"), MessageId.make("msg-1")],
        });
        yield* h.emitReply(chat, t.turnId, "working");

        yield* h.adapter.sendTurn({
          threadId: chat,
          input: "Also inspect this zoomed screenshot.",
          messageId: MessageId.make("msg-2"),
          attachments: [img3],
          imageMessageIds: [MessageId.make("msg-2")],
        });

        // End turn -> recovery preserves exact 1..3 display order, attachmentIds, and source messageIds.
        yield* h.emitHostEvent("turn.completed", { state: "completed" });
        const recovery = h.lastEnvelope();
        assert.equal(recovery.type, "missingReplies");
        const activeRecords = recovery.activeRecords as ReadonlyArray<Record<string, unknown>>;
        const images = activeRecords[0]!.images as ReadonlyArray<Record<string, unknown>>;
        assert.equal(images.length, 3);
        assert.deepEqual(
          images.map((img) => ({
            position: img.position,
            attachmentId: img.attachmentId,
            messageId: img.messageId,
          })),
          [
            { position: 1, attachmentId: "att-001", messageId: "msg-1" },
            { position: 2, attachmentId: "att-002", messageId: "msg-1" },
            { position: 3, attachmentId: "att-003", messageId: "msg-2" },
          ],
        );
      } finally {
        NodeFS.rmSync(tmpDir, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, NodePathPlatform.layer))),
  );

  it.effect(
    "handles interrupted tools, recorded submission receipts, unknown outcomes, failed summaries, and stale snapshots safely",
    () =>
      Effect.gen(function* () {
        let shouldThrowSummary = true;
        const h = yield* makeHarness({
          summarizer: (text) => {
            if (shouldThrowSummary) throw new Error("summarizer unavailable");
            return `summary:${text}`;
          },
        });

        const chatSubmitted = ThreadId.make("vibe-item:submitted:1");
        const chatInterrupted = ThreadId.make("vibe-item:interrupted:2");

        yield* h.adapter.startSession({
          threadId: chatSubmitted,
          cwd: "/wt/submitted",
          runtimeMode: "full-access",
        });
        yield* h.adapter.startSession({
          threadId: chatInterrupted,
          cwd: "/wt/interrupted",
          runtimeMode: "full-access",
        });

        // Failed summary falls back safely without losing intent or constraints.
        const tSub = yield* h.adapter.sendTurn({
          threadId: chatSubmitted,
          input: "Finish PR and submit.\nNever push to main.",
        });
        const recSubInitial = getSharedRequestContext(chatSubmitted, tSub.turnId)!;
        assert.isTrue(recSubInitial.summaryFailed);
        assert.include(recSubInitial.originalIntent, "Finish PR and submit.");
        assert.deepEqual(recSubInitial.constraints, ["Never push to main."]);

        yield* h.emitReply(chatSubmitted, tSub.turnId, "working");
        shouldThrowSummary = false;

        const tInt = yield* h.adapter.sendTurn({
          threadId: chatInterrupted,
          input: "Run deploy verification and submit.",
        });

        // Apply a valid decision update and verify stale snapshot seq is rejected.
        const currentSeq = getSharedRequestContext(chatSubmitted, tSub.turnId)!.seq;
        assert.isTrue(
          updateSharedRequestContext(chatSubmitted, tSub.turnId, {
            expectedSeq: currentSeq,
            decision: "Use atomic SQLite transaction",
            timestamp: 1000,
          }),
        );
        // Stale seq must be rejected without clobbering newer decision.
        assert.isFalse(
          updateSharedRequestContext(chatSubmitted, tSub.turnId, {
            expectedSeq: currentSeq,
            decision: "STALE_OVERWRITE",
            timestamp: 1001,
          }),
        );
        // Wrong requestId must also be rejected (strict isolation).
        assert.isFalse(
          updateSharedRequestContext(chatSubmitted, tInt.turnId, {
            decision: "CROSS_CHAT_CORRUPTION",
            timestamp: 1002,
          }),
        );

        // Record a durable submission receipt on chatSubmitted before host tool interruption.
        assert.isTrue(
          recordSharedRequestReceipt(chatSubmitted, tSub.turnId, {
            kind: "recorded_submission",
            toolName: "vibe_submit_work",
            receiptId: "submit-receipt-99",
            summary: "Submitted commit deadbeef for independent review",
            recordedAt: 1003,
          }),
        );

        // Simulate a tool call that starts and never completes before turn.completed (interrupted mid-submit).
        yield* h.emitHostEvent(
          "item.started",
          { itemType: "mcp_tool_call", title: "vibe_submit_work" },
          { itemId: RuntimeItemId.make("tool-mid-submit-1") },
        );
        yield* h.emitHostEvent("turn.completed", { state: "completed" });

        // Recovery must reinstall protocol (uncertain delivery due to interrupted tool),
        // carry the recorded receipt without reconcileBeforeRetry on chatSubmitted,
        // and carry reconcileBeforeRetry on chatInterrupted!
        const recovery = h.lastEnvelope();
        assert.equal(recovery.type, "missingReplies");
        assert.isString(recovery.protocol);
        assert.equal(recovery.protocolReason, "unconfirmed_delivery");
        assert.include(
          String(recovery.message),
          "Never replay or re-submit actions already listed in receipts",
        );
        assert.include(String(recovery.message), "reconcileBeforeRetry");

        const activeRecords = recovery.activeRecords as ReadonlyArray<Record<string, unknown>>;
        const subEntry = activeRecords.find((entry) => entry.chatId === chatSubmitted)!;
        const intEntry = activeRecords.find((entry) => entry.chatId === chatInterrupted)!;

        assert.isDefined(subEntry);
        assert.isDefined(intEntry);
        assert.deepEqual(subEntry.decisions, ["Use atomic SQLite transaction"]);
        assert.equal(
          (subEntry.receipts as ReadonlyArray<Record<string, unknown>>)[0]!.receiptId,
          "submit-receipt-99",
        );
        assert.isUndefined(subEntry.reconcileBeforeRetry);

        assert.isString(intEntry.reconcileBeforeRetry);
        assert.include(String(intEntry.reconcileBeforeRetry), "reconcile");
      }),
  );
});
