// @effect-diagnostics preferSchemaOverJson:off - Test harness parses the adapter's own protocol envelopes.
import {
  EventId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type ProviderRuntimeEvent,
  type ProviderSendTurnInput,
  type RuntimeItemId,
  type ThreadId,
  TurnId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type { ProviderAdapterError } from "../Errors.ts";
import {
  makeSharedConversation,
  type SharedConversationOptions,
} from "../Layers/sharedConversation.ts";
import { isSharedHost } from "../Layers/sharedConversationProtocol.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import { SharedUsageLedger } from "../sharedUsageLedger.ts";

type Adapter = ProviderAdapterShape<ProviderAdapterError>;
type ReplyType = "working" | "waiting" | "update" | "final";

export interface PendingEntry {
  readonly chatId: ThreadId;
  readonly requestId: TurnId;
}

export interface Envelope {
  readonly type: string;
  readonly chatId?: ThreadId;
  readonly requestId?: TurnId;
  readonly message?: string;
  readonly pending?: ReadonlyArray<PendingEntry>;
}

export interface SentPrompt {
  /** Milliseconds since this fleet started. */
  readonly at: number;
  readonly raw: string;
  readonly envelope: Envelope;
}

/** Lets the adapter's own fibers run between clock steps. */
export const settle = Effect.gen(function* () {
  for (let i = 0; i < 6; i += 1) yield* Effect.yieldNow;
});

/**
 * A shared conversation over a scripted provider, on the test clock. `onPrompt` sees every
 * prompt that would have reached the provider; `onSend` can refuse one instead.
 */
export const makeFleet = Effect.fn("makeFleet")(function* (options: {
  readonly provider: string;
  readonly onPrompt?: (prompt: SentPrompt, turnId: TurnId) => void;
  readonly onSend?: (raw: string) => Effect.Effect<void, ProviderAdapterError>;
  /** The adapter opened a conversation, which starts out empty. `open` counts it in. */
  readonly onConversation?: (open: number) => void;
  readonly native?: Partial<Adapter>;
  readonly shared?: SharedConversationOptions;
}) {
  // The test clock runs on from one scenario to the next.
  const startedAt = yield* Clock.currentTimeMillis;
  const elapsed = Effect.map(Clock.currentTimeMillis, (now) => now - startedAt);
  const provider = ProviderDriverKind.make(options.provider);
  const instanceId = ProviderInstanceId.make(`fleet-${options.provider}`);
  const stream = yield* Queue.unbounded<ProviderRuntimeEvent>();
  const prompts: SentPrompt[] = [];
  const emitted: ProviderRuntimeEvent[] = [];
  let hostId: ThreadId | undefined;
  let turnSeq = 0;
  let eventSeq = 0;
  let activeTurn: TurnId | undefined;
  /** Agents that were started and not stopped yet. */
  const openHosts = new Set<ThreadId>();

  const emitHost = (
    type: ProviderRuntimeEvent["type"],
    payload: Record<string, unknown>,
    extra?: { readonly itemId?: RuntimeItemId; readonly turnId?: TurnId },
  ) => {
    if (!hostId) return;
    const turnId = extra?.turnId ?? activeTurn;
    Queue.offerUnsafe(stream, {
      eventId: EventId.make(`fleet-event-${++eventSeq}`),
      provider,
      providerInstanceId: instanceId,
      threadId: hostId,
      ...(turnId ? { turnId } : {}),
      ...(extra?.itemId ? { itemId: extra.itemId } : {}),
      createdAt: "2026-01-01T00:00:00.000Z",
      type,
      payload,
    } as unknown as ProviderRuntimeEvent);
    if (type === "turn.completed") activeTurn = undefined;
  };
  const reply = (chatId: ThreadId, requestId: TurnId, type: ReplyType, text?: string) =>
    emitHost("content.delta", {
      streamKind: "assistant_text",
      delta: `${JSON.stringify({ chatId, requestId, type, ...(text ? { text } : {}) })}\n`,
    });

  const session = (threadId: ThreadId, cwd = "/") => ({
    threadId,
    provider,
    providerInstanceId: instanceId,
    status: "ready" as const,
    cwd,
    runtimeMode: "full-access" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  const native = {
    provider,
    capabilities: {
      sessionModelSwitch: "in-session",
      liveSteering: "native",
      messageDeliveryReceipts: false,
    },
    startSession: (input: { readonly threadId: ThreadId; readonly cwd?: string }) =>
      Effect.sync(() => {
        if (isSharedHost(input.threadId)) {
          hostId = input.threadId;
          openHosts.add(input.threadId);
          options.onConversation?.(openHosts.size);
        }
        return session(input.threadId, input.cwd);
      }),
    sendTurn: (input: ProviderSendTurnInput) =>
      Effect.gen(function* () {
        const raw = input.input ?? "";
        yield* options.onSend?.(raw) ?? Effect.void;
        const turnId =
          input.liveSteerTarget?.activeTurnId ?? TurnId.make(`fleet-turn-${++turnSeq}`);
        activeTurn = turnId;
        const prompt: SentPrompt = {
          at: yield* elapsed,
          raw,
          envelope: JSON.parse(raw) as Envelope,
        };
        prompts.push(prompt);
        options.onPrompt?.(prompt, turnId);
        return { threadId: input.threadId, turnId };
      }),
    interruptTurn: () => Effect.void,
    respondToRequest: () => Effect.void,
    respondToUserInput: () => Effect.void,
    stopSession: (threadId: ThreadId) => Effect.sync(() => void openHosts.delete(threadId)),
    listSessions: () => Effect.succeed([]),
    hasSession: () => Effect.succeed(false),
    readThread: (threadId: ThreadId) => Effect.succeed({ threadId, turns: [] }),
    rollbackThread: (threadId: ThreadId) => Effect.succeed({ threadId, turns: [] }),
    stopAll: () => Effect.void,
    streamEvents: Stream.fromQueue(stream),
    ...options.native,
  } as unknown as Adapter;

  const adapter = yield* makeSharedConversation(
    native,
    instanceId,
    "/",
    Effect.succeed(true),
    undefined,
    { usageLedger: new SharedUsageLedger({ nowMs: () => 1_760_000_000_000 }), ...options.shared },
  );
  yield* adapter.streamEvents.pipe(
    Stream.runForEach((event) => Effect.sync(() => emitted.push(event))),
    Effect.forkScoped,
  );
  const open = (threadId: ThreadId, modelSelection?: ModelSelection) =>
    adapter.startSession({
      threadId,
      cwd: `/worktrees/${threadId}`,
      runtimeMode: "full-access",
      ...(modelSelection ? { modelSelection } : {}),
    });
  const start = Effect.fn("fleet.start")(function* (threadId: ThreadId, input: string) {
    yield* open(threadId);
    const { turnId } = yield* adapter.sendTurn({ threadId, input });
    return turnId;
  });
  const advance = Effect.fn("fleet.advance")(function* (ms: number, step = 1_000) {
    yield* settle;
    for (let passed = 0; passed < ms; passed += step) {
      yield* TestClock.adjust(`${Math.min(step, ms - passed)} millis`);
      yield* settle;
    }
  });
  return {
    adapter,
    instanceId,
    startedAt,
    elapsed,
    prompts,
    emitted,
    emitHost,
    reply,
    open,
    start,
    advance,
  };
});
