import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import * as EffectAcpClient from "effect-acp/client";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/schema";

import {
  sessionUpdateIsReplay,
  type AcpSessionModeState,
  type AcpToolCallState,
  type SessionLoadGate,
} from "./AcpRuntimeModel.ts";
import {
  makeConfigOptionOperations,
  sessionConfigOptionsFromSetup,
} from "./sessionRuntime/configOptions.ts";
import {
  descendantProcessGroupsFromPs,
  makeProcessShutdown,
  spawnAcpChildProcess,
} from "./sessionRuntime/processLifecycle.ts";
import {
  makeNativePromptDispatchTracker,
  makePromptControlOperations,
} from "./sessionRuntime/promptControl.ts";
import { handleSessionUpdate } from "./sessionRuntime/sessionUpdates.ts";
import { makeRpcHelpers, makeSessionStarter } from "./sessionRuntime/startup.ts";
import type {
  AcpAssistantSegmentState,
  AcpSessionEventStreamBarrier,
  AcpSessionPromptOptions,
  AcpSessionRequestLogEvent,
  AcpSessionRuntimeEvent,
  AcpSessionRuntimeOptions,
  AcpSessionRuntimeService,
  AcpSessionRuntimeStartResult,
  AcpSpawnInput,
  AcpStartState,
  PendingNativePromptDispatch,
} from "./sessionRuntime/types.ts";

export {
  descendantProcessGroupsFromPs,
  type AcpSessionEventStreamBarrier,
  type AcpSessionPromptOptions,
  type AcpSessionRequestLogEvent,
  type AcpSessionRuntimeEvent,
  type AcpSessionRuntimeOptions,
  type AcpSessionRuntimeStartResult,
  type AcpSpawnInput,
};

export class AcpSessionRuntime extends Context.Service<
  AcpSessionRuntime,
  AcpSessionRuntimeService
>()("t3/provider/acp/AcpSessionRuntime") {}

export const make = (
  options: AcpSessionRuntimeOptions,
): Effect.Effect<
  AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | Crypto.Crypto | Scope.Scope
> =>
  Effect.gen(function* () {
    const crypto = yield* Crypto.Crypto;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const runtimeScope = yield* Scope.Scope;
    const eventQueue = yield* Queue.unbounded<AcpSessionRuntimeEvent>();
    const modeStateRef = yield* Ref.make<AcpSessionModeState | undefined>(undefined);
    const toolCallsRef = yield* Ref.make(new Map<string, AcpToolCallState>());
    const assistantItemRuntimeId = yield* crypto.randomUUIDv4.pipe(
      Effect.mapError(
        (cause) =>
          new EffectAcpErrors.AcpTransportError({
            detail: "Failed to generate an ACP assistant item runtime identifier.",
            cause,
          }),
      ),
    );
    const assistantSegmentRef = yield* Ref.make<AcpAssistantSegmentState>({ nextSegmentIndex: 0 });
    const configOptionsRef = yield* Ref.make(sessionConfigOptionsFromSetup(undefined));
    const startStateRef = yield* Ref.make<AcpStartState>({ _tag: "NotStarted" });
    const promptSerializationSemaphore = yield* Semaphore.make(1);
    const activePromptFibersRef = yield* Ref.make<
      ReadonlyArray<Fiber.Fiber<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>>
    >([]);
    const pendingNativePromptDispatchesRef = yield* Ref.make<
      ReadonlyMap<string, PendingNativePromptDispatch>
    >(new Map());
    const sessionLoadGateRef = yield* Ref.make<Option.Option<SessionLoadGate>>(Option.none());

    const { logRequest, withOptionalRpcTimeout, runLoggedRequest } = makeRpcHelpers(options);

    const child = yield* spawnAcpChildProcess({
      options,
      spawner,
      runtimeScope,
    });
    const { captureDescendantProcessGroups, shutdown } = yield* makeProcessShutdown({
      options,
      spawner,
      child,
    });

    const { resolveNativePromptDispatch, unregisterNativePromptDispatch } =
      makeNativePromptDispatchTracker(pendingNativePromptDispatchesRef);

    const acpContext = yield* Layer.build(
      EffectAcpClient.layerChildProcess(child, {
        ...(options.protocolLogging?.logIncoming !== undefined
          ? { logIncoming: options.protocolLogging.logIncoming }
          : {}),
        ...(options.protocolLogging?.logOutgoing !== undefined
          ? { logOutgoing: options.protocolLogging.logOutgoing }
          : {}),
        ...(options.protocolLogging?.logger ? { logger: options.protocolLogging.logger } : {}),
        onRequestEnqueued: resolveNativePromptDispatch,
      }),
    ).pipe(Effect.provideService(Scope.Scope, runtimeScope));

    const acp = yield* Effect.service(EffectAcpClient.AcpClient).pipe(Effect.provide(acpContext));

    yield* acp.handleSessionUpdate((notification) =>
      Effect.gen(function* () {
        const gate = yield* Ref.get(sessionLoadGateRef);
        if (Option.isSome(gate) && gate.value.active) {
          const lastActivityAtMillis = yield* Clock.currentTimeMillis;
          yield* Ref.set(
            sessionLoadGateRef,
            Option.some({
              ...gate.value,
              lastActivityAtMillis,
            }),
          );
          return;
        }
        if (sessionUpdateIsReplay(notification)) {
          return;
        }
        const startState = yield* Ref.get(startStateRef);
        // One runtime projects one root ACP session. Child-session updates need
        // explicit lineage routing and must never be flattened into this stream.
        if (
          startState._tag !== "Started" ||
          notification.sessionId !== startState.result.sessionId
        ) {
          return;
        }
        yield* handleSessionUpdate({
          queue: eventQueue,
          modeStateRef,
          toolCallsRef,
          assistantSegmentRef,
          assistantItemRuntimeId,
          params: notification,
        });
      }),
    );

    const getStartedState = Effect.gen(function* () {
      const state = yield* Ref.get(startStateRef);
      if (state._tag === "Started") {
        return state.result;
      }
      return yield* new EffectAcpErrors.AcpTransportError({
        detail: "ACP session runtime has not been started",
        cause: "ACP session runtime has not been started",
      });
    });

    const { setConfigOption, setMode, setModel, setSessionModel } = makeConfigOptionOperations({
      acp,
      configOptionsRef,
      modeStateRef,
      getStartedState,
      runLoggedRequest,
    });

    const { start } = makeSessionStarter({
      options,
      acp,
      runtimeScope,
      startStateRef,
      modeStateRef,
      configOptionsRef,
      sessionLoadGateRef,
      logRequest,
      withOptionalRpcTimeout,
      runLoggedRequest,
    });

    const { prompt, cancel, closeSession } = makePromptControlOperations({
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
    });

    return {
      handleRequestPermission: acp.handleRequestPermission,
      handleElicitation: acp.handleElicitation,
      handleReadTextFile: acp.handleReadTextFile,
      handleWriteTextFile: acp.handleWriteTextFile,
      handleCreateTerminal: acp.handleCreateTerminal,
      handleTerminalOutput: acp.handleTerminalOutput,
      handleTerminalWaitForExit: acp.handleTerminalWaitForExit,
      handleTerminalKill: acp.handleTerminalKill,
      handleTerminalRelease: acp.handleTerminalRelease,
      handleSessionUpdate: acp.handleSessionUpdate,
      handleElicitationComplete: acp.handleElicitationComplete,
      handleUnknownExtRequest: acp.handleUnknownExtRequest,
      handleUnknownExtNotification: acp.handleUnknownExtNotification,
      handleExtRequest: acp.handleExtRequest,
      handleExtNotification: acp.handleExtNotification,
      start: () => start,
      getEvents: () => Stream.fromQueue(eventQueue),
      drainEvents: Effect.gen(function* () {
        const acknowledge = yield* Deferred.make<void>();
        yield* Queue.offer(eventQueue, {
          _tag: "EventStreamBarrier",
          acknowledge,
        });
        yield* Deferred.await(acknowledge);
      }),
      getModeState: Ref.get(modeStateRef),
      getConfigOptions: Ref.get(configOptionsRef),
      prompt,
      cancel,
      closeSession,
      shutdown,
      setMode,
      setConfigOption,
      setModel,
      setSessionModel,
      request: (method, payload) =>
        runLoggedRequest(method, payload, acp.raw.request(method, payload)),
      notify: acp.raw.notify,
    } satisfies AcpSessionRuntime["Service"];
  });

export const layer = (
  options: AcpSessionRuntimeOptions,
): Layer.Layer<
  AcpSessionRuntime,
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | Crypto.Crypto
> => Layer.effect(AcpSessionRuntime, make(options));
