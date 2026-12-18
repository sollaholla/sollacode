import * as Cause from "effect/Cause";
import type * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Predicate from "effect/Predicate";
import type * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import type * as Semaphore from "effect/Semaphore";
import type * as EffectAcpClient from "effect-acp/client";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpProtocol from "effect-acp/protocol";
import type * as EffectAcpSchema from "effect-acp/schema";

import { closeActiveAssistantSegment } from "./sessionUpdates.ts";
import type {
  AcpAssistantSegmentState,
  AcpSessionPromptOptions,
  AcpSessionRuntimeEvent,
  AcpSessionRuntimeOptions,
  AcpStartedState,
  PendingNativePromptDispatch,
  RunLoggedRequest,
} from "./types.ts";

export function makeNativePromptDispatchTracker(
  pendingNativePromptDispatchesRef: Ref.Ref<ReadonlyMap<string, PendingNativePromptDispatch>>,
) {
  const resolveNativePromptDispatch = Effect.fn("AcpSessionRuntime.resolveNativePromptDispatch")(
    function* (event: EffectAcpProtocol.AcpRequestEnqueuedEvent) {
      if (
        event.method !== "session/prompt" ||
        !Predicate.hasProperty(event.payload, "messageId") ||
        !Predicate.isString(event.payload.messageId)
      ) {
        return;
      }
      const messageId = event.payload.messageId;
      const onNativeDispatch = yield* Ref.modify(pendingNativePromptDispatchesRef, (pending) => {
        const registration = pending.get(messageId);
        if (!registration) {
          return [Effect.void, pending] as const;
        }
        const next = new Map(pending);
        next.delete(messageId);
        return [registration.onNativeDispatch, next] as const;
      });
      yield* onNativeDispatch;
    },
  );

  const unregisterNativePromptDispatch = (
    messageId: string,
    registration: PendingNativePromptDispatch,
  ) =>
    Ref.update(pendingNativePromptDispatchesRef, (pending) => {
      if (pending.get(messageId) !== registration) {
        return pending;
      }
      const next = new Map(pending);
      next.delete(messageId);
      return next;
    });

  return {
    resolveNativePromptDispatch,
    unregisterNativePromptDispatch,
  };
}

export function makePromptControlOperations(deps: {
  readonly options: AcpSessionRuntimeOptions;
  readonly crypto: Crypto.Crypto;
  readonly acp: EffectAcpClient.AcpClient["Service"];
  readonly runtimeScope: Scope.Scope;
  readonly eventQueue: Queue.Queue<AcpSessionRuntimeEvent>;
  readonly assistantSegmentRef: Ref.Ref<AcpAssistantSegmentState>;
  readonly promptSerializationSemaphore: Semaphore.Semaphore;
  readonly activePromptFibersRef: Ref.Ref<
    ReadonlyArray<Fiber.Fiber<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>>
  >;
  readonly pendingNativePromptDispatchesRef: Ref.Ref<
    ReadonlyMap<string, PendingNativePromptDispatch>
  >;
  readonly unregisterNativePromptDispatch: (
    messageId: string,
    registration: PendingNativePromptDispatch,
  ) => Effect.Effect<void>;
  readonly captureDescendantProcessGroups: Effect.Effect<void>;
  readonly getStartedState: Effect.Effect<AcpStartedState, EffectAcpErrors.AcpError>;
  readonly runLoggedRequest: RunLoggedRequest;
}) {
  const {
    options,
    crypto,
    acp,
    runtimeScope,
    eventQueue,
    assistantSegmentRef,
    promptSerializationSemaphore,
    activePromptFibersRef,
    pendingNativePromptDispatchesRef,
    unregisterNativePromptDispatch,
    captureDescendantProcessGroups,
    getStartedState,
    runLoggedRequest,
  } = deps;

  const prompt = (
    payload: Omit<EffectAcpSchema.PromptRequest, "sessionId">,
    promptOptions?: AcpSessionPromptOptions,
  ) => {
    const sendPrompt = Effect.gen(function* () {
      const started = yield* getStartedState;
      yield* closeActiveAssistantSegment({
        queue: eventQueue,
        assistantSegmentRef,
      });
      let messageId = typeof payload.messageId === "string" ? payload.messageId : undefined;
      if (messageId === undefined && promptOptions?.onNativeDispatch) {
        messageId = yield* crypto.randomUUIDv4.pipe(
          Effect.mapError(
            (cause) =>
              new EffectAcpErrors.AcpTransportError({
                detail: "Failed to generate an ACP prompt message identifier.",
                cause,
              }),
          ),
        );
      }
      const requestPayload = {
        sessionId: started.sessionId,
        ...payload,
        ...(messageId === undefined ? {} : { messageId }),
      } satisfies EffectAcpSchema.PromptRequest;
      const cancelledResponse = {
        stopReason: "cancelled",
      } satisfies EffectAcpSchema.PromptResponse;
      const nativeDispatchRegistration = promptOptions?.onNativeDispatch
        ? { onNativeDispatch: promptOptions.onNativeDispatch }
        : undefined;
      const promptRpc = Effect.gen(function* () {
        if (nativeDispatchRegistration && messageId !== undefined) {
          yield* Ref.update(pendingNativePromptDispatchesRef, (pending) =>
            new Map(pending).set(messageId, nativeDispatchRegistration),
          );
        }
        return yield* runLoggedRequest(
          "session/prompt",
          requestPayload,
          acp.agent.prompt(requestPayload),
        );
      }).pipe(
        Effect.ensuring(
          nativeDispatchRegistration && messageId !== undefined
            ? unregisterNativePromptDispatch(messageId, nativeDispatchRegistration)
            : Effect.void,
        ),
      );
      const promptRpcFiber = yield* promptRpc.pipe(Effect.forkIn(runtimeScope));
      yield* Ref.update(activePromptFibersRef, (fibers) => [...fibers, promptRpcFiber]);
      return yield* Fiber.join(promptRpcFiber).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.succeed(cancelledResponse)
            : Effect.failCause(cause),
        ),
        Effect.ensuring(
          Effect.gen(function* () {
            yield* Fiber.interrupt(promptRpcFiber).pipe(Effect.ignore);
            yield* Ref.update(activePromptFibersRef, (fibers) =>
              fibers.filter((fiber) => fiber !== promptRpcFiber),
            );
          }),
        ),
        Effect.tap(() =>
          closeActiveAssistantSegment({
            queue: eventQueue,
            assistantSegmentRef,
          }),
        ),
      );
    });
    return options.concurrentPrompts === true
      ? sendPrompt
      : promptSerializationSemaphore.withPermit(sendPrompt);
  };

  const cancel = getStartedState.pipe(
    Effect.flatMap((started) =>
      Effect.gen(function* () {
        yield* captureDescendantProcessGroups;
        const cancelPayload = {
          sessionId: started.sessionId,
          ...(options.cancelNotificationMeta ? { _meta: options.cancelNotificationMeta } : {}),
        } satisfies EffectAcpSchema.CancelNotification;
        const sendCancel = acp.agent.cancel(cancelPayload).pipe(Effect.ignore);
        // Deliver cancel to the agent before tearing down the local prompt
        // RPC, otherwise Grok keeps generating after the GUI already looks
        // stopped. Repeat when requested so a second confirm matches the
        // TUI's Enter/Esc-while-cancelling gesture.
        yield* sendCancel;
        const extraCancels = options.extraCancelNotifications ?? 0;
        for (let extra = 0; extra < extraCancels; extra += 1) {
          if (options.extraCancelNotificationDelay !== undefined) {
            yield* Effect.sleep(options.extraCancelNotificationDelay);
          }
          yield* sendCancel;
        }
        const activePromptFibers = yield* Ref.get(activePromptFibersRef);
        yield* Effect.forEach(
          activePromptFibers,
          (fiber) => Fiber.interrupt(fiber).pipe(Effect.ignore),
          { concurrency: "unbounded" },
        );
      }),
    ),
  );

  const closeSession = captureDescendantProcessGroups.pipe(
    Effect.andThen(getStartedState),
    Effect.flatMap((started) => {
      const closeCapability =
        started.initializeResult.agentCapabilities?.sessionCapabilities?.close;
      if (closeCapability === undefined || closeCapability === null) {
        return Effect.void;
      }
      const payload = {
        sessionId: started.sessionId,
      } satisfies EffectAcpSchema.CloseSessionRequest;
      return runLoggedRequest("session/close", payload, acp.agent.closeSession(payload)).pipe(
        Effect.asVoid,
      );
    }),
  );

  return {
    prompt,
    cancel,
    closeSession,
  };
}
