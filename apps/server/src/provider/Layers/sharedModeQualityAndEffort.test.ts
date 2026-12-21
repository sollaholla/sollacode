// @effect-diagnostics preferSchemaOverJson:off - Focused tests verifying shared-mode effort propagation, attention handling, host liveness, and anti-shortcutting safeguards.
import {
  EventId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeItemId,
  ThreadId,
  TurnId,
  type ModelSelection,
  type ProviderRuntimeEvent,
  type ProviderSendTurnInput,
  type ProviderSession,
  type ProviderSessionStartInput,
} from "@t3tools/contracts";
import { AGENT_CONTINUE_PROMPT } from "@t3tools/shared/agentMode";
import { chooseAutoEffort } from "@t3tools/shared/autoEffort";
import { assert, describe, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as AnalyticsService from "../../telemetry/AnalyticsService.ts";
import { type ProviderAdapterError } from "../Errors.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import { ProviderAdapterRegistry } from "../Services/ProviderAdapterRegistry.ts";
import { ProviderService } from "../Services/ProviderService.ts";
import { ProviderSessionDirectory } from "../Services/ProviderSessionDirectory.ts";
import { SharedContextState } from "../sharedContextState.ts";
import { buildTurnStartParams } from "./codexSessionRuntime/protocolParams.ts";
import * as ProviderEventLoggers from "./ProviderEventLoggers.ts";
import { ProviderServiceLive } from "./ProviderService.ts";
import { makeSharedConversation } from "./sharedConversation.ts";
import {
  buildSharedConversationInstructions,
  completionHint,
  isSharedHost,
  sharedCursor,
  sharedRequest,
  sharedStatusCheckMessage,
} from "./sharedConversationProtocol.ts";

type Adapter = ProviderAdapterShape<ProviderAdapterError>;

function makeRecordingNativeAdapter(input: {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly liveSteering?: "native" | "unsupported" | undefined;
}) {
  return Effect.gen(function* () {
    const stream = yield* Queue.unbounded<ProviderRuntimeEvent>();
    let hostId: ThreadId | undefined;
    let turnSeq = 0;
    let evtSeq = 0;
    let activeHostTurnId: TurnId | undefined;

    const startCalls: Array<ProviderSessionStartInput> = [];
    const sendCalls: Array<ProviderSendTurnInput> = [];
    const sessions = new Map<ThreadId, ProviderSession>();

    const native: Adapter = {
      provider: input.driver,
      capabilities: {
        sessionModelSwitch: "in-session",
        liveSteering: input.liveSteering ?? "native",
        messageDeliveryReceipts: false,
      },
      startSession: vi.fn((startInput: ProviderSessionStartInput) =>
        Effect.sync(() => {
          startCalls.push(startInput);
          if (isSharedHost(startInput.threadId)) {
            hostId = startInput.threadId;
          }
          const session: ProviderSession = {
            threadId: startInput.threadId,
            provider: input.driver,
            providerInstanceId: input.instanceId,
            status: "ready",
            cwd: startInput.cwd ?? "/",
            model: startInput.modelSelection?.model,
            runtimeMode: startInput.runtimeMode,
            createdAt: "2026-12-21T00:00:00.000Z",
            updatedAt: "2026-12-21T00:00:00.000Z",
          };
          sessions.set(startInput.threadId, session);
          return session;
        }),
      ),
      sendTurn: vi.fn((sendInput: ProviderSendTurnInput) =>
        Effect.sync(() => {
          sendCalls.push(sendInput);
          const turnId =
            sendInput.liveSteerTarget?.activeTurnId ?? TurnId.make(`host-turn-${++turnSeq}`);
          activeHostTurnId = turnId;
          return { threadId: sendInput.threadId, turnId };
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
      streamEvents: Stream.fromQueue(stream),
    };

    const emitHost = (
      event: Omit<
        ProviderRuntimeEvent,
        "eventId" | "provider" | "providerInstanceId" | "threadId" | "createdAt"
      >,
    ) => {
      if (!hostId) throw new Error("Expected active shared host");
      Queue.offerUnsafe(stream, {
        ...event,
        eventId: EventId.make(`evt-${++evtSeq}`),
        provider: input.driver,
        providerInstanceId: input.instanceId,
        threadId: hostId,
        createdAt: "2026-12-21T00:00:00.000Z",
      } as ProviderRuntimeEvent);
    };

    const emitReply = (
      chatId: ThreadId,
      requestId: TurnId,
      type: "working" | "waiting" | "update" | "final",
      text?: string,
      completeTurn = false,
    ) =>
      Effect.gen(function* () {
        emitHost({
          type: "content.delta",
          turnId: activeHostTurnId,
          payload: {
            streamKind: "assistant_text",
            delta: `${JSON.stringify({ chatId, requestId, type, ...(text ? { text } : {}) })}\n`,
          },
        } as never);
        if (completeTurn) {
          emitHost({
            type: "turn.completed",
            turnId: activeHostTurnId,
            payload: { state: "completed" },
          } as never);
        }
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
      });

    return {
      native,
      startCalls,
      sendCalls,
      emitHost,
      emitReply,
      getHostId: () => hostId,
      getActiveTurnId: () => activeHostTurnId,
    };
  });
}

describe("Shared mode effort propagation, attention handling, and anti-shortcutting parity", () => {
  it.effect(
    "propagates effort and model options identically to non-shared mode across initial start, subsequent turns, idle option changes, and handoff for every provider adapter",
    () =>
      Effect.gen(function* () {
        const specs: ReadonlyArray<{
          readonly driver: ProviderDriverKind;
          readonly model: string;
          readonly optionId: string;
          readonly initialValue: string;
          readonly updatedValue: string;
          readonly extraOptions?: ReadonlyArray<{ readonly id: string; readonly value: boolean }>;
          readonly liveSteering?: "native" | "unsupported";
        }> = [
          {
            driver: ProviderDriverKind.make("codex"),
            model: "gpt-5.4",
            optionId: "reasoningEffort",
            initialValue: "high",
            updatedValue: "xhigh",
            extraOptions: [{ id: "fastMode", value: true }],
          },
          {
            driver: ProviderDriverKind.make("claudeAgent"),
            model: "claude-opus-4-6",
            optionId: "effort",
            initialValue: "high",
            updatedValue: "xhigh",
            extraOptions: [{ id: "fastMode", value: true }],
          },
          {
            driver: ProviderDriverKind.make("antigravity"),
            model: "gemini-4-neon",
            optionId: "effort",
            initialValue: "medium",
            updatedValue: "high",
          },
          {
            driver: ProviderDriverKind.make("cursor"),
            model: "claude-4.5-sonnet",
            optionId: "effort",
            initialValue: "medium",
            updatedValue: "high",
          },
          {
            driver: ProviderDriverKind.make("opencode"),
            model: "anthropic/claude-opus-4-6",
            optionId: "variant",
            initialValue: "medium",
            updatedValue: "high",
          },
          {
            driver: ProviderDriverKind.make("grok"),
            model: "grok-4",
            optionId: "effort",
            initialValue: "medium",
            updatedValue: "high",
          },
          {
            driver: ProviderDriverKind.make("kimi"),
            model: "kimi-k2",
            optionId: "effort",
            initialValue: "medium",
            updatedValue: "high",
            liveSteering: "unsupported",
          },
          {
            driver: ProviderDriverKind.make("deepcode"),
            model: "deepcode-1",
            optionId: "effort",
            initialValue: "high",
            updatedValue: "max",
            liveSteering: "unsupported",
          },
          {
            driver: ProviderDriverKind.make("muse"),
            model: "muse-1",
            optionId: "effort",
            initialValue: "medium",
            updatedValue: "high",
          },
        ];

        for (const spec of specs) {
          const instanceId = ProviderInstanceId.make(String(spec.driver));
          const fx = yield* makeRecordingNativeAdapter({
            driver: spec.driver,
            instanceId,
            liveSteering: spec.liveSteering,
          });
          const shared = yield* makeSharedConversation(
            fx.native,
            instanceId,
            "/",
            Effect.succeed(true),
          );
          yield* Stream.runDrain(shared.streamEvents).pipe(Effect.forkScoped);

          const initialSelection: ModelSelection = {
            instanceId,
            model: spec.model,
            options: [
              { id: spec.optionId, value: spec.initialValue },
              ...(spec.extraOptions ?? []),
            ],
          };
          const updatedSelection: ModelSelection = {
            instanceId,
            model: spec.model,
            options: [
              { id: spec.optionId, value: spec.updatedValue },
              ...(spec.extraOptions ?? []),
            ],
          };

          const chatA = ThreadId.make(`chat-a-${spec.driver}`);
          const chatB = ThreadId.make(`chat-b-${spec.driver}`);
          yield* shared.startSession({
            threadId: chatA,
            provider: spec.driver,
            providerInstanceId: instanceId,
            cwd: "/workspace/project-a",
            runtimeMode: "full-access",
            modelSelection: initialSelection,
            autoCompactionThresholdPercentage: 80,
            tokenOptimizerEnabled: true,
          });

          // A secondary chat calling startSession without modelSelection must NOT
          // retire the host or wipe out the configured selection.
          yield* shared.startSession({
            threadId: chatB,
            provider: spec.driver,
            providerInstanceId: instanceId,
            cwd: "/workspace/project-b",
            runtimeMode: "full-access",
          });
          assert.equal(fx.startCalls.length, 1);
          assert.deepEqual(fx.startCalls[0]?.modelSelection, initialSelection);
          assert.equal(fx.startCalls[0]?.autoCompactionThresholdPercentage, 80);
          assert.equal(fx.startCalls[0]?.tokenOptimizerEnabled, true);

          // Turn 1: initial request propagates exact selection, interactionMode, messageText, compaction & optimizer flags.
          const t1 = yield* shared.sendTurn({
            threadId: chatA,
            input: "Debug the race condition thoroughly.",
            messageText: "Debug the race condition thoroughly.",
            interactionMode: "default",
            modelSelection: initialSelection,
            autoCompactionThresholdPercentage: 80,
            tokenOptimizerEnabled: true,
          });
          assert.deepEqual(fx.sendCalls[0]?.modelSelection, initialSelection);
          assert.equal(fx.sendCalls[0]?.interactionMode, "default");
          assert.equal(fx.sendCalls[0]?.messageText, "Debug the race condition thoroughly.");
          assert.equal(fx.sendCalls[0]?.autoCompactionThresholdPercentage, 80);
          assert.equal(fx.sendCalls[0]?.tokenOptimizerEnabled, true);

          // Finish Turn 1 so the host becomes idle.
          yield* fx.emitReply(chatA, t1.turnId, "final", "Fixed and verified.", true);

          // Turn 2: effort changes while host is idle (without a separate startSession call).
          // Shared conversation MUST reopen the idle host with updatedSelection so session-scoped
          // effort options (such as Claude fixed effort) AND turn-scoped options both propagate.
          const t2 = yield* shared.sendTurn({
            threadId: chatA,
            input: "Audit the full auth flow at higher effort.",
            messageText: "Audit the full auth flow at higher effort.",
            interactionMode: "default",
            modelSelection: updatedSelection,
          });
          assert.equal(fx.startCalls.length, 2);
          assert.deepEqual(fx.startCalls[1]?.modelSelection, updatedSelection);
          assert.equal(fx.startCalls[1]?.autoCompactionThresholdPercentage, 80);
          assert.equal(fx.startCalls[1]?.tokenOptimizerEnabled, true);
          assert.deepEqual(fx.sendCalls[1]?.modelSelection, updatedSelection);
          assert.equal(fx.sendCalls[1]?.interactionMode, "default");
          assert.equal(fx.sendCalls[1]?.messageText, "Audit the full auth flow at higher effort.");
          assert.equal(fx.sendCalls[1]?.autoCompactionThresholdPercentage, 80);
          assert.equal(fx.sendCalls[1]?.tokenOptimizerEnabled, true);

          yield* fx.emitReply(chatA, t2.turnId, "final", "Audit complete.", true);
          yield* shared.stopAll();
        }
      }),
  );

  it.effect(
    "produces identical Codex turn/start collaborationMode and reasoningEffort params between shared and non-shared mode",
    () =>
      Effect.gen(function* () {
        const nonShared = yield* buildTurnStartParams({
          threadId: "thread-normal",
          runtimeMode: "full-access",
          prompt: "Investigate the failure.",
          model: "gpt-5.4",
          effort: "xhigh",
          interactionMode: "default",
        });
        const shared = yield* buildTurnStartParams({
          threadId: "solla-shared:host-1",
          runtimeMode: "full-access",
          prompt: '{"type":"request","message":"Investigate the failure."}',
          model: "gpt-5.4",
          effort: "xhigh",
          interactionMode: "default",
        });

        assert.equal(shared.effort, nonShared.effort);
        assert.equal(shared.collaborationMode?.mode, nonShared.collaborationMode?.mode);
        assert.equal(
          shared.collaborationMode?.settings.reasoning_effort,
          nonShared.collaborationMode?.settings.reasoning_effort,
        );
        assert.equal(
          shared.collaborationMode?.settings.developer_instructions,
          nonShared.collaborationMode?.settings.developer_instructions,
        );
      }),
  );

  it.effect(
    "preserves Claude Auto effort workLevel across missingReplies continuations and strips solla_initialization boilerplate",
    () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const fx = yield* makeRecordingNativeAdapter({
          driver: ProviderDriverKind.make("claudeAgent"),
          instanceId,
        });
        const shared = yield* makeSharedConversation(
          fx.native,
          instanceId,
          "/",
          Effect.succeed(true),
        );
        yield* Stream.runDrain(shared.streamEvents).pipe(Effect.forkScoped);

        const chat = ThreadId.make("chat-auto-effort");
        const autoSelection: ModelSelection = {
          instanceId,
          model: "claude-opus-4-6",
          options: [{ id: "effort", value: "auto" }],
        };
        yield* shared.startSession({
          threadId: chat,
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: instanceId,
          cwd: "/repo",
          runtimeMode: "full-access",
          modelSelection: autoSelection,
        });

        const promptText = "Debug the root cause of the race condition in auth.ts";
        yield* shared.sendTurn({
          threadId: chat,
          input: `<solla_initialization>\nTools: ...\n</solla_initialization>\n\n${promptText}`,
          messageText: promptText,
          interactionMode: "default",
          modelSelection: autoSelection,
        });

        // Initial turn passes clean user messageText so Auto effort chooses "high".
        const firstChoice = chooseAutoEffort({
          text: fx.sendCalls[0]?.messageText ?? fx.sendCalls[0]?.input ?? "",
          previous: "medium",
        });
        assert.equal(firstChoice.level, "high");

        // End host turn without emitting final -> triggers missingReplies continuation turn.
        fx.emitHost({
          type: "turn.completed",
          turnId: fx.getActiveTurnId(),
          payload: { state: "completed" },
        } as never);
        for (let i = 0; i < 6; i += 1) yield* Effect.yieldNow;

        assert.equal(fx.sendCalls.length, 2);
        assert.equal(fx.sendCalls[1]?.messageText, AGENT_CONTINUE_PROMPT);
        assert.equal(fx.sendCalls[1]?.interactionMode, "default");

        // Continuation choice MUST keep workLevel ("high") instead of dropping to "medium".
        const recoveryChoice = chooseAutoEffort({
          text: fx.sendCalls[1]?.messageText ?? "",
          previous: "high",
        });
        assert.equal(recoveryChoice.level, "high");
        assert.equal(recoveryChoice.reason, "continuation");

        // Even without explicit messageText, <solla_initialization> must not spoof deep work on a brief aside.
        const briefWithInit = chooseAutoEffort({
          text: `<solla_initialization>\n${"debug audit investigate ".repeat(80)}\n</solla_initialization>\n\nStatus?`,
          previous: "high",
        });
        assert.equal(briefWithInit.level, "low");
        assert.equal(briefWithInit.reason, "brief");
      }),
  );

  it.effect(
    "propagates current effort and model options across ProviderService restart recovery instead of stale persisted selection",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const instanceId = ProviderInstanceId.make("codex");
        const fx = yield* makeRecordingNativeAdapter({ driver, instanceId });
        const sharedAdapter = yield* makeSharedConversation(
          fx.native,
          instanceId,
          "/",
          Effect.succeed(true),
        );

        const threadId = ThreadId.make("thread-restart-effort");
        const staleSelection: ModelSelection = {
          instanceId,
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "low" }],
        };
        const currentSelection: ModelSelection = {
          instanceId,
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "xhigh" }],
        };

        let binding: {
          threadId: ThreadId;
          provider: ProviderDriverKind;
          providerInstanceId: ProviderInstanceId;
          status: "starting" | "running" | "stopped" | "error";
          runtimeMode: "full-access";
          resumeCursor: unknown;
          runtimePayload: Record<string, unknown>;
        } = {
          threadId,
          provider: driver,
          providerInstanceId: instanceId,
          status: "running",
          runtimeMode: "full-access",
          resumeCursor: sharedCursor,
          runtimePayload: {
            cwd: "/workspace/app",
            modelSelection: staleSelection,
            sessionGeneration: "gen-before-restart",
          },
        };

        const directoryLayer = Layer.succeed(ProviderSessionDirectory, {
          upsert: (input) =>
            Effect.sync(() => {
              binding = {
                ...binding,
                status: input.status ?? binding.status,
                resumeCursor:
                  input.resumeCursor !== undefined ? input.resumeCursor : binding.resumeCursor,
                runtimePayload: {
                  ...binding.runtimePayload,
                  ...(input.runtimePayload && typeof input.runtimePayload === "object"
                    ? (input.runtimePayload as Record<string, unknown>)
                    : {}),
                },
              };
            }),
          upsertIfCurrent: () => Effect.succeed(true),
          getProvider: () => Effect.succeed(driver),
          getBinding: (id) =>
            Effect.succeed(id === threadId ? Option.some(binding as never) : Option.none()),
          listThreadIds: () => Effect.succeed([threadId]),
          listBindings: () => Effect.succeed([binding as never]),
        });

        const changesPubSub = yield* PubSub.unbounded<void>();
        const registryLayer = Layer.succeed(ProviderAdapterRegistry, {
          getByInstance: () => Effect.succeed(sharedAdapter),
          getInstanceInfo: () =>
            Effect.succeed({
              instanceId,
              driverKind: driver,
              displayName: "Codex",
              enabled: true,
              continuationIdentity: {
                driverKind: driver,
                continuationKey: "codex:default",
                resumesAcrossInstances: false,
              },
            }),
          listProviders: () => Effect.succeed([driver]),
          listInstances: () => Effect.succeed([instanceId]),
          streamChanges: Stream.empty,
          subscribeChanges: PubSub.subscribe(changesPubSub),
        });

        const serviceLayer = ProviderServiceLive.pipe(
          Layer.provideMerge(directoryLayer),
          Layer.provideMerge(registryLayer),
          Layer.provideMerge(AnalyticsService.layerTest),
          Layer.provideMerge(
            Layer.succeed(
              ProviderEventLoggers.ProviderEventLoggers,
              ProviderEventLoggers.NoOpProviderEventLoggers,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* ProviderService;
          yield* service.sendTurn({
            threadId,
            messageId: MessageId.make("msg-after-restart"),
            input: "Continue after restart at xhigh effort.",
            messageText: "Continue after restart at xhigh effort.",
            interactionMode: "default",
            modelSelection: currentSelection,
            autoCompactionThresholdPercentage: 75,
            tokenOptimizerEnabled: true,
          });
        }).pipe(Effect.provide(serviceLayer));

        // The recovered host MUST start and run at currentSelection ("xhigh"), NOT staleSelection ("low").
        assert.equal(fx.startCalls.length, 1);
        assert.deepEqual(fx.startCalls[0]?.modelSelection, currentSelection);
        assert.equal(fx.startCalls[0]?.autoCompactionThresholdPercentage, 75);
        assert.equal(fx.startCalls[0]?.tokenOptimizerEnabled, true);
        assert.equal(fx.sendCalls.length, 1);
        assert.deepEqual(fx.sendCalls[0]?.modelSelection, currentSelection);
        assert.equal(fx.sendCalls[0]?.interactionMode, "default");
      }),
  );

  it.effect(
    "defers statusCheck interruptions while a single shared task streams reasoning or executes native tools, while still probing genuinely silent tasks and silent siblings",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const instanceId = ProviderInstanceId.make("codex");
        const fx = yield* makeRecordingNativeAdapter({ driver, instanceId });
        const shared = yield* makeSharedConversation(
          fx.native,
          instanceId,
          "/",
          Effect.succeed(true),
          undefined,
          { wakeCoalesceMs: 100 },
        );
        yield* Stream.runDrain(shared.streamEvents).pipe(Effect.forkScoped);

        const soleChat = ThreadId.make("chat-sole-deep-work");
        yield* shared.startSession({
          threadId: soleChat,
          provider: driver,
          cwd: "/workspace",
          runtimeMode: "full-access",
        });
        const soleTurn = yield* shared.sendTurn({
          threadId: soleChat,
          input: "Deeply refactor and test the module.",
          interactionMode: "default",
        });
        const callsAfterStart = fx.sendCalls.length;

        // 1. Active reasoning_text deltas every 45s across 3 minutes must NOT trigger a statusCheck liveSteer.
        for (let step = 0; step < 4; step += 1) {
          yield* TestClock.adjust("45 seconds");
          fx.emitHost({
            type: "content.delta",
            turnId: fx.getActiveTurnId(),
            payload: { streamKind: "reasoning_text", delta: `Analyzing step ${step}...` },
          } as never);
          yield* Effect.yieldNow;
        }
        assert.equal(fx.sendCalls.length, callsAfterStart);

        // 2. An in-flight native tool execution running for 3+ minutes must NOT trigger statusCheck or timeout.
        fx.emitHost({
          type: "item.started",
          turnId: fx.getActiveTurnId(),
          itemId: RuntimeItemId.make("cmd-long-test"),
          payload: { itemType: "command_execution", title: "pnpm test" },
        } as never);
        yield* Effect.yieldNow;
        for (let step = 0; step < 6; step += 1) {
          yield* TestClock.adjust("30 seconds");
          yield* Effect.yieldNow;
        }
        assert.equal(fx.sendCalls.length, callsAfterStart);

        // Complete the tool, then let the sole chat stay completely silent for 90s -> genuine stall probe fires.
        fx.emitHost({
          type: "item.completed",
          turnId: fx.getActiveTurnId(),
          itemId: RuntimeItemId.make("cmd-long-test"),
          payload: { itemType: "command_execution", status: "completed" },
        } as never);
        yield* Effect.yieldNow;
        for (let step = 0; step < 3; step += 1) {
          yield* TestClock.adjust("30 seconds");
          yield* Effect.yieldNow;
        }
        assert.isAtLeast(fx.sendCalls.length, callsAfterStart + 1);
        const probeEnvelope = JSON.parse(fx.sendCalls.at(-1)!.input ?? "{}") as {
          readonly type: string;
          readonly message: string;
        };
        assert.equal(probeEnvelope.type, "statusCheck");
        assert.include(probeEnvelope.message, "Do not emit final early");
        assert.notInclude(probeEnvelope.message, "immediately");

        yield* fx.emitReply(soleChat, soleTurn.turnId, "final", "All checks passed.", true);

        // 3. When 2 siblings are active, host tool activity MUST NOT mask a silent sibling.
        const sibA = ThreadId.make("chat-sib-active");
        const sibB = ThreadId.make("chat-sib-silent");
        yield* shared.startSession({
          threadId: sibA,
          provider: driver,
          runtimeMode: "full-access",
        });
        yield* shared.startSession({
          threadId: sibB,
          provider: driver,
          runtimeMode: "full-access",
        });
        const turnA = yield* shared.sendTurn({ threadId: sibA, input: "Task A" });
        const turnB = yield* shared.sendTurn({ threadId: sibB, input: "Task B" });
        const callsWithTwo = fx.sendCalls.length;

        fx.emitHost({
          type: "item.started",
          turnId: fx.getActiveTurnId(),
          itemId: RuntimeItemId.make("cmd-multi"),
          payload: { itemType: "command_execution", title: "build" },
        } as never);
        yield* Effect.yieldNow;
        yield* fx.emitReply(sibA, turnA.turnId, "update", "Working on A", false);
        for (let step = 0; step < 3; step += 1) {
          yield* TestClock.adjust("30 seconds");
          yield* Effect.yieldNow;
        }
        assert.isAtLeast(fx.sendCalls.length, callsWithTwo + 1);
        const multiProbe = JSON.parse(fx.sendCalls.at(-1)!.input ?? "{}") as {
          readonly type: string;
          readonly pending: ReadonlyArray<{ readonly chatId: string }>;
        };
        assert.equal(multiProbe.type, "statusCheck");
        assert.include(
          multiProbe.pending.map((p) => p.chatId),
          sibB,
        );

        yield* fx.emitReply(sibA, turnA.turnId, "final", "A done", false);
        yield* fx.emitReply(sibB, turnB.turnId, "final", "B done", true);
      }),
  );

  it("frames shared-mode protocol against premature stopping/shortcutting and preserves multi-requirement intent in SharedContextState", () => {
    const protocol = buildSharedConversationInstructions(0);
    assert.include(protocol, "Give one active request full focus");
    assert.include(protocol, "never shortcut, under-scope, read hyper-literally, or stop early");
    assert.notInclude(protocol, "Send addressed final immediately");
    assert.notInclude(protocol, "Required AGENT_STOP");
    assert.include(
      completionHint,
      "Add AGENT_STOP on its own last escaped line only when required and truly done or blocked.",
    );
    assert.include(sharedStatusCheckMessage, "Do not emit final early");
    assert.include(sharedStatusCheckMessage, "never repeat a recorded action/submission");

    const singleEnvelope = JSON.parse(
      sharedRequest(
        { threadId: ThreadId.make("chat-single"), input: "Fix bug", interactionMode: "default" },
        TurnId.make("req-1"),
        "/repo",
        false,
        [],
        {
          policyVersion: "v1",
          installBase: true,
          installReview: false,
          activeRequestCount: 1,
        },
      ),
    ) as { readonly activeRequests?: number };
    assert.equal(singleEnvelope.activeRequests, 1);

    // Multi-requirement prompt > 800 chars must not be truncated at 360 chars during recovery.
    const state = new SharedContextState();
    const longRequirements = [
      "Fix the range parsing and formatting module end-to-end across all callers.",
      "Background: " + "Detailed context explaining the legacy parser failure modes. ".repeat(8),
      "Acceptance Criteria:",
      "- Must support negative integer bounds in both parseRange and formatRange.",
      "- Verify reversed bounds throw RangeError with clear diagnostics.",
      "- Ensure summarizeRanges formats single-value ranges compactly and merges adjacent intervals.",
      "- Add comprehensive automated tests covering every edge case and confirm all pass.",
    ].join("\n");
    const chatId = ThreadId.make("chat-long-intent");
    const reqId = TurnId.make("req-long-intent");
    state.upsertRequest({
      chatId,
      requestId: reqId,
      workingDirectory: "/repo",
      mode: "default",
      message: longRequirements,
      followUp: false,
      timestamp: 1000,
    });
    const entry = state.buildRecoveryEntries(new Map([[chatId, reqId]]))[0]!;
    assert.isAbove(entry.originalIntent.length, 600);
    assert.include(entry.originalIntent, "summarizeRanges formats single-value ranges compactly");
    assert.isAtLeast(entry.constraints?.length ?? 0, 4);
    assert.isTrue(
      (entry.constraints ?? []).some((c) => c.includes("negative integer bounds")),
      "Expected bulleted acceptance criterion to be preserved in constraints",
    );
  });

  it.effect(
    "honors configured maxSubagents > 1 instead of hard-killing allowed subagents while still hard-stopping at limit 0",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const fx = yield* makeRecordingNativeAdapter({ driver, instanceId });
        let maxSubagents = 4;
        const shared = yield* makeSharedConversation(
          fx.native,
          instanceId,
          "/",
          Effect.succeed(true),
          undefined,
          { getMaxSubagents: () => maxSubagents },
        );
        const completed: Array<ProviderRuntimeEvent> = [];
        yield* shared.streamEvents.pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              if (event.type === "turn.completed") completed.push(event);
            }),
          ),
          Effect.forkScoped,
        );

        const chat = ThreadId.make("chat-subagent-allowed");
        yield* shared.startSession({
          threadId: chat,
          provider: driver,
          runtimeMode: "full-access",
        });
        const t1 = yield* shared.sendTurn({ threadId: chat, input: "Parallel audit" });

        // With maxSubagents = 4, a local_agent task must NOT fail the chat.
        fx.emitHost({
          type: "task.started",
          turnId: fx.getActiveTurnId(),
          payload: { taskId: "sub-1", taskType: "local_agent" },
        } as never);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.equal(completed.length, 0);

        yield* fx.emitReply(chat, t1.turnId, "final", "Audit done.", true);
        assert.equal(completed.length, 1);
        assert.equal((completed[0]!.payload as { state: string }).state, "completed");

        // With maxSubagents = 0, a local_agent task MUST still hard-stop the chat.
        maxSubagents = 0;
        yield* shared.sendTurn({ threadId: chat, input: "Second pass" });
        fx.emitHost({
          type: "task.started",
          turnId: fx.getActiveTurnId(),
          payload: { taskId: "sub-2", taskType: "local_agent" },
        } as never);
        for (let i = 0; i < 6; i += 1) yield* Effect.yieldNow;
        assert.equal(completed.length, 2);
        assert.equal((completed[1]!.payload as { state: string }).state, "failed");
      }),
  );

  it.effect(
    "preserves tokenOptimizerEnabled and autoCompactionThresholdPercentage on cancel() live-steer while a sibling remains active",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const fx = yield* makeRecordingNativeAdapter({ driver, instanceId });
        const shared = yield* makeSharedConversation(
          fx.native,
          instanceId,
          "/",
          Effect.succeed(true),
        );
        yield* Stream.runDrain(shared.streamEvents).pipe(Effect.forkScoped);

        const selection: ModelSelection = {
          instanceId,
          model: "claude-opus-4-6",
          options: [{ id: "effort", value: "high" }],
        };
        const chatA = ThreadId.make("chat-cancel-a");
        const chatB = ThreadId.make("chat-cancel-b");
        yield* shared.startSession({
          threadId: chatA,
          provider: driver,
          providerInstanceId: instanceId,
          cwd: "/workspace/a",
          runtimeMode: "full-access",
          modelSelection: selection,
          autoCompactionThresholdPercentage: 80,
          tokenOptimizerEnabled: true,
        });
        yield* shared.startSession({
          threadId: chatB,
          provider: driver,
          providerInstanceId: instanceId,
          cwd: "/workspace/b",
          runtimeMode: "full-access",
          modelSelection: selection,
          autoCompactionThresholdPercentage: 80,
          tokenOptimizerEnabled: true,
        });

        const turnA = yield* shared.sendTurn({
          threadId: chatA,
          input: "Work on task A",
          messageText: "Work on task A",
          interactionMode: "default",
          modelSelection: selection,
          autoCompactionThresholdPercentage: 80,
          tokenOptimizerEnabled: true,
        });
        const turnB = yield* shared.sendTurn({
          threadId: chatB,
          input: "Work on task B",
          messageText: "Work on task B",
          interactionMode: "default",
          modelSelection: selection,
          autoCompactionThresholdPercentage: 80,
          tokenOptimizerEnabled: true,
        });

        // Cancel chatA while chatB is still active -> cancel() live-steer must preserve host options.
        yield* shared.interruptTurn(chatA, turnA.turnId);
        const cancelCall = fx.sendCalls.at(-1);
        assert.isDefined(cancelCall);
        const cancelPayload = JSON.parse(cancelCall!.input ?? "{}") as { readonly type?: string };
        assert.equal(cancelPayload.type, "cancel");
        assert.equal(cancelCall!.tokenOptimizerEnabled, true);
        assert.equal(cancelCall!.autoCompactionThresholdPercentage, 80);
        assert.deepEqual(cancelCall!.modelSelection, selection);
        assert.isUndefined(cancelCall!.interactionMode);

        yield* fx.emitReply(chatB, turnB.turnId, "final", "B done.", true);
        yield* shared.stopAll();
      }),
  );
});
