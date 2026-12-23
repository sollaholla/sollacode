// @effect-diagnostics preferSchemaOverJson:off - Shared protocol JSON envelopes are read back as plain test data.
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
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { ProviderAdapterRequestError, type ProviderAdapterError } from "../Errors.ts";
import {
  makeSharedConversation,
  type SharedConversationOptions,
} from "../Layers/sharedConversation.ts";
import { isSharedHost } from "../Layers/sharedConversationProtocol.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";

type Adapter = ProviderAdapterShape<ProviderAdapterError>;

/** One prompt as the shared conversation received it. */
export interface SharedEnvelope {
  readonly type?: string;
  readonly chatId?: string;
  readonly requestId?: string;
  readonly protocol?: string;
  readonly message?: string;
  readonly workingDirectory?: string;
  readonly activeContext?: SharedEnvelopeRecord;
  readonly activeRecords?: ReadonlyArray<SharedEnvelopeRecord>;
  readonly pending?: ReadonlyArray<{
    readonly chatId: string;
    readonly requestId: string;
    readonly events?: ReadonlyArray<{ readonly kind: string; readonly summary: string }>;
    readonly messages?: ReadonlyArray<{ readonly message: string; readonly historyNote?: string }>;
  }>;
  readonly [key: string]: unknown;
}

export interface SharedEnvelopeRecord {
  readonly chatId: string;
  readonly requestId: string;
  readonly workingDirectory: string;
  readonly originalIntent: string;
  readonly latestSteering?: ReadonlyArray<string>;
  readonly constraints?: ReadonlyArray<string>;
  readonly receipts?: ReadonlyArray<{ readonly receiptId: string; readonly kind: string }>;
  readonly earlierReceipts?: ReadonlyArray<{ readonly receiptId: string }>;
  readonly images?: ReadonlyArray<{ readonly path: string }>;
  readonly reconcileBeforeRetry?: string;
}

/**
 * The shared conversation adapter over a scripted provider. Nothing here starts a real
 * provider: prompts are recorded, and replies and host events are whatever a test emits.
 */
export const makeSharedConversationHarness = (
  input: {
    readonly instanceId?: string;
    readonly options?: SharedConversationOptions;
    readonly storage?: Parameters<typeof makeSharedConversation>[4];
  } = {},
) =>
  Effect.gen(function* () {
    const provider = ProviderDriverKind.make("codex");
    const instanceId = ProviderInstanceId.make(input.instanceId ?? "shared-harness");
    const hostEvents = yield* Queue.unbounded<ProviderRuntimeEvent>();
    const nativeSessions = new Map<ThreadId, ProviderSession>();
    const prompts: Array<ProviderSendTurnInput> = [];
    const emitted: Array<ProviderRuntimeEvent> = [];
    let hostId: ThreadId | undefined;
    let hostsStarted = 0;
    let hostTurn = 0;
    let activeTurn: TurnId | undefined;
    let sequence = 0;
    let refusals = 0;
    let held: Deferred.Deferred<void> | undefined;

    const native: Adapter = {
      provider,
      capabilities: {
        sessionModelSwitch: "in-session",
        liveSteering: "native",
        messageDeliveryReceipts: false,
      },
      startSession: (start) =>
        Effect.sync(() => {
          if (isSharedHost(start.threadId)) {
            hostId = start.threadId;
            hostsStarted += 1;
            activeTurn = undefined;
          }
          const session: ProviderSession = {
            threadId: start.threadId,
            provider,
            providerInstanceId: instanceId,
            status: "ready",
            cwd: start.cwd ?? "/",
            model: start.modelSelection?.model,
            runtimeMode: start.runtimeMode,
            createdAt: "2026-12-19T00:00:00.000Z",
            updatedAt: "2026-12-19T00:00:00.000Z",
          };
          nativeSessions.set(start.threadId, session);
          return session;
        }),
      sendTurn: (turn) =>
        Effect.gen(function* () {
          prompts.push(turn);
          const release = held;
          held = undefined;
          if (release) yield* Deferred.await(release);
          if (refusals > 0) {
            refusals -= 1;
            return yield* new ProviderAdapterRequestError({
              provider,
              method: "sendTurn",
              detail: "The provider did not take the prompt",
            });
          }
          if (!turn.liveSteerTarget || !activeTurn) {
            hostTurn += 1;
            activeTurn = TurnId.make(`host-turn-${hostTurn}`);
          }
          return { threadId: turn.threadId, turnId: activeTurn };
        }),
      interruptTurn: () => Effect.void,
      respondToRequest: () => Effect.void,
      respondToUserInput: () => Effect.void,
      stopSession: (threadId) => Effect.sync(() => void nativeSessions.delete(threadId)),
      listSessions: () => Effect.succeed([...nativeSessions.values()]),
      hasSession: (threadId) => Effect.succeed(nativeSessions.has(threadId)),
      readThread: (threadId) => Effect.succeed({ threadId, turns: [] }),
      rollbackThread: (threadId) => Effect.succeed({ threadId, turns: [] }),
      stopAll: () => Effect.sync(() => nativeSessions.clear()),
      streamEvents: Stream.fromQueue(hostEvents),
    };
    const adapter = yield* makeSharedConversation(
      native,
      instanceId,
      "/",
      Effect.succeed(true),
      input.storage,
      { wakeCoalesceMs: 0, ...input.options },
    );
    yield* adapter.streamEvents.pipe(
      Stream.runForEach((event) => Effect.sync(() => void emitted.push(event))),
      Effect.forkScoped,
    );

    /** Lets every fiber that can run do so. No test here depends on time passing. */
    const settle = Effect.repeat(Effect.yieldNow, { times: 40 });

    const emitHostEvent = (
      type: ProviderRuntimeEvent["type"],
      payload: Record<string, unknown>,
      extra?: Partial<Record<"itemId" | "createdAt", string>> & { readonly from?: ThreadId },
    ) =>
      Effect.gen(function* () {
        if (!hostId) throw new Error("No shared host session is open");
        sequence += 1;
        yield* Queue.offer(hostEvents, {
          eventId: EventId.make(`host-event-${sequence}`),
          provider,
          providerInstanceId: instanceId,
          threadId: extra?.from ?? hostId,
          ...(activeTurn ? { turnId: activeTurn } : {}),
          createdAt: extra?.createdAt ?? "2026-12-19T00:00:00.000Z",
          type,
          payload,
          ...(extra?.itemId ? { itemId: RuntimeItemId.make(extra.itemId) } : {}),
        } as ProviderRuntimeEvent);
        yield* settle;
      });
    const emitText = (delta: string, extra?: Parameters<typeof emitHostEvent>[2]) =>
      emitHostEvent("content.delta", { streamKind: "assistant_text", delta }, extra);
    const frame = (chatId: ThreadId, requestId: TurnId, type: string, text?: string) =>
      `${JSON.stringify({ chatId, requestId, type, ...(text === undefined ? {} : { text }) })}\n`;

    const start = (threadId: ThreadId, cwd = `/work/${threadId}`, model = "model-one") =>
      adapter.startSession({
        threadId,
        cwd,
        runtimeMode: "full-access",
        modelSelection: { instanceId, model },
      });
    const send = (
      threadId: ThreadId,
      text: string,
      extra?: Partial<Omit<ProviderSendTurnInput, "threadId" | "input">>,
    ) => adapter.sendTurn({ threadId, input: text, ...extra });

    return {
      adapter,
      native,
      instanceId,
      prompts,
      emitted,
      settle,
      start,
      send,
      frame,
      emitHostEvent,
      emitText,
      reply: (chatId: ThreadId, requestId: TurnId, type: string, text?: string) =>
        emitText(frame(chatId, requestId, type, text)),
      endHostTurn: (state = "completed") =>
        state === "aborted"
          ? emitHostEvent("turn.aborted", {})
          : emitHostEvent("turn.completed", { state }),
      refuseNext: (count = 1) => {
        refusals = count;
      },
      /** Makes the provider sit on the next prompt until the returned effect runs. */
      holdNext: () => {
        const release = Deferred.makeUnsafe<void>();
        held = release;
        return Deferred.succeed(release, undefined);
      },
      hostsStarted: () => hostsStarted,
      hostId: () => hostId,
      envelope: (index: number) => JSON.parse(prompts.at(index)?.input ?? "{}") as SharedEnvelope,
      envelopes: (from = 0) =>
        prompts.slice(from).map((prompt) => JSON.parse(prompt.input ?? "{}") as SharedEnvelope),
      /** What the person sees in one chat, in order. */
      shown: (threadId: ThreadId) =>
        emitted.flatMap((event) =>
          event.threadId === threadId && event.type === "content.delta"
            ? [event.payload.delta]
            : [],
        ),
      completed: (threadId: ThreadId) =>
        emitted.flatMap((event) =>
          event.threadId === threadId && event.type === "turn.completed"
            ? [event.payload.state]
            : [],
        ),
    };
  });
