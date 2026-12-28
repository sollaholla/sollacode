/**
 * ProviderServiceLive - Cross-provider orchestration layer.
 *
 * Routes validated transport/API calls to provider adapters through
 * `ProviderAdapterRegistry` and `ProviderSessionDirectory`, and exposes a
 * unified provider event stream for subscribers.
 *
 * It does not implement provider protocol details (adapter concern).
 *
 * @module ProviderServiceLive
 */
import * as NodeCrypto from "node:crypto";

import {
  ProviderInterruptTurnInput,
  ProviderPromoteQueuedTurnInput,
  ProviderRespondToRequestInput,
  ProviderRespondToUserInputInput,
  ProviderStopTaskInput,
  type MessageId,
  type ProviderInstanceId,
  type ProviderSession,
  type ThreadId,
} from "@t3tools/contracts";
import { causeErrorTag } from "@t3tools/shared/observability";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import {
  providerMetricAttributes,
  providerTurnsTotal,
  withMetrics,
} from "../../observability/Metrics.ts";
import { ProviderAdapterRequestError } from "../Errors.ts";
import * as ProviderService from "../Services/ProviderService.ts";
import {
  decodeInputOrValidationError,
  forkResumeCursor,
  hasSollaIntroducedProvider,
  isPendingForkResumeCursor,
  ProviderRollbackConversationInput,
  readPendingContextRecovery,
  readPersistedCwd,
  readPersistedModelSelection,
  readSollaGlobalRulesHashForProvider,
  readSollaInstructionHashForProvider,
  readSollaKnownToolsForProvider,
  toValidationError,
  type ProviderServiceLiveOptions,
  type ProviderServiceMethod,
} from "./providerService/bindingHelpers.ts";
import { makeProviderServiceRuntime } from "./providerService/serviceRuntime.ts";
import { makeProviderSessionLifecycle } from "./providerService/sessionLifecycle.ts";
import { makeProviderTurnDispatch } from "./providerService/turnDispatch.ts";

export type { ProviderServiceLiveOptions } from "./providerService/bindingHelpers.ts";

const makeProviderService = Effect.fn("makeProviderService")(function* (
  options?: ProviderServiceLiveOptions,
) {
  const runtime = yield* makeProviderServiceRuntime(options);
  const lifecycle = makeProviderSessionLifecycle(runtime);
  const { sendTurn } = makeProviderTurnDispatch(runtime, lifecycle);

  const {
    analytics,
    registry,
    directory,
    runtimeEventPubSub,
    nowIso,
    requireBindingInstanceId,
    persistPendingContextRecovery,
    upsertSessionBinding,
  } = runtime;
  const { resolveRoutableSession, startSession, stopSession, listSessions, runStopAll } = lifecycle;

  const interruptTurn: ProviderServiceMethod<"interruptTurn"> = Effect.fn("interruptTurn")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.interruptTurn",
        schema: ProviderInterruptTurnInput,
        payload: rawInput,
      });
      let metricProvider = "unknown";
      return yield* Effect.gen(function* () {
        const routed = yield* resolveRoutableSession({
          threadId: input.threadId,
          operation: "ProviderService.interruptTurn",
          // A control-plane cancel must never spawn or recover a provider just
          // to stop it. If the binding is gone, the reactor still releases the
          // local turn authoritatively.
          allowRecovery: false,
        });
        metricProvider = routed.adapter.provider;
        yield* Effect.annotateCurrentSpan({
          "provider.operation": "interrupt-turn",
          "provider.kind": routed.adapter.provider,
          "provider.thread_id": input.threadId,
          "provider.turn_id": input.turnId,
        });
        yield* routed.adapter.interruptTurn(routed.threadId, input.turnId);
        yield* analytics.record("provider.turn.interrupted", {
          provider: routed.adapter.provider,
        });
      }).pipe(
        withMetrics({
          counter: providerTurnsTotal,
          outcomeAttributes: () =>
            providerMetricAttributes(metricProvider, {
              operation: "interrupt",
            }),
        }),
      );
    },
  );

  const promoteQueuedTurn: ProviderServiceMethod<"promoteQueuedTurn"> = Effect.fn(
    "promoteQueuedTurn",
  )(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.promoteQueuedTurn",
      schema: ProviderPromoteQueuedTurnInput,
      payload: rawInput,
    });
    const routed = yield* resolveRoutableSession({
      threadId: input.threadId,
      operation: "ProviderService.promoteQueuedTurn",
      allowRecovery: false,
    });
    const promote = routed.adapter.promoteQueuedTurn;
    if (promote === undefined) {
      return yield* new ProviderAdapterRequestError({
        provider: routed.adapter.provider,
        method: "queue/interject",
        detail: `Provider '${routed.adapter.provider}' cannot promote queued turns.`,
      });
    }
    return yield* promote(routed.threadId, input.messageIds);
  });

  const promoteWaitingTurn: NonNullable<ProviderServiceMethod<"promoteWaitingTurn">> = Effect.fn(
    "promoteWaitingTurn",
  )(function* (input) {
    const binding = Option.getOrUndefined(
      yield* directory.getBinding(input.threadId).pipe(Effect.orElseSucceed(() => Option.none())),
    );
    const tried = new Set<ProviderInstanceId>();
    const tryInstance = (instanceId: ProviderInstanceId) =>
      Effect.gen(function* () {
        tried.add(instanceId);
        const adapter = yield* registry
          .getByInstance(instanceId)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (!adapter?.promoteWaitingTurn) return null;
        return yield* adapter.promoteWaitingTurn(input.threadId).pipe(
          Effect.catch((error) =>
            Effect.logWarning("ProviderService.promoteWaitingTurn.failed", {
              threadId: input.threadId,
              providerInstanceId: instanceId,
              error,
            }).pipe(Effect.as(null)),
          ),
        );
      });
    if (binding?.providerInstanceId !== undefined) {
      const boundResult = yield* tryInstance(binding.providerInstanceId);
      if (boundResult !== null && boundResult.reason !== "not-waiting") {
        return boundResult;
      }
    }
    const instances = yield* registry
      .listInstances()
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ProviderInstanceId>));
    for (const instanceId of instances) {
      if (tried.has(instanceId)) continue;
      const result = yield* tryInstance(instanceId);
      if (result !== null && result.reason !== "not-waiting") {
        return result;
      }
    }
    return { promoted: false, reason: "not-waiting" as const };
  });

  const stopTask: ProviderServiceMethod<"stopTask"> = Effect.fn("stopTask")(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.stopTask",
      schema: ProviderStopTaskInput,
      payload: rawInput,
    });
    const routed = yield* resolveRoutableSession({
      threadId: input.threadId,
      operation: "ProviderService.stopTask",
      allowRecovery: false,
    });
    yield* Effect.annotateCurrentSpan({
      "provider.operation": "stop-task",
      "provider.kind": routed.adapter.provider,
      "provider.thread_id": input.threadId,
      "provider.task_id": input.taskId,
    });
    const stop = routed.adapter.stopTask;
    if (stop === undefined || routed.adapter.capabilities.taskStop === false) {
      // Surfaced rather than swallowed: the caller renders a stop control and
      // must be able to tell the user the kill did not land, instead of
      // hiding the row and leaving the task running.
      return yield* new ProviderAdapterRequestError({
        provider: routed.adapter.provider,
        method: "task/stop",
        detail: `Provider '${routed.adapter.provider}' cannot stop individual tasks.`,
      });
    }
    yield* stop(routed.threadId, input.taskId);
  });

  const respondToRequest: ProviderServiceMethod<"respondToRequest"> = Effect.fn("respondToRequest")(
    function* (rawInput) {
      const input = yield* decodeInputOrValidationError({
        operation: "ProviderService.respondToRequest",
        schema: ProviderRespondToRequestInput,
        payload: rawInput,
      });
      let metricProvider = "unknown";
      return yield* Effect.gen(function* () {
        const routed = yield* resolveRoutableSession({
          threadId: input.threadId,
          operation: "ProviderService.respondToRequest",
          allowRecovery: true,
        });
        metricProvider = routed.adapter.provider;
        yield* Effect.annotateCurrentSpan({
          "provider.operation": "respond-to-request",
          "provider.kind": routed.adapter.provider,
          "provider.thread_id": input.threadId,
          "provider.request_id": input.requestId,
        });
        yield* routed.adapter.respondToRequest(routed.threadId, input.requestId, input.decision);
        yield* analytics.record("provider.request.responded", {
          provider: routed.adapter.provider,
          decision: input.decision,
        });
      }).pipe(
        withMetrics({
          counter: providerTurnsTotal,
          outcomeAttributes: () =>
            providerMetricAttributes(metricProvider, {
              operation: "approval-response",
            }),
        }),
      );
    },
  );

  const respondToUserInput: ProviderServiceMethod<"respondToUserInput"> = Effect.fn(
    "respondToUserInput",
  )(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.respondToUserInput",
      schema: ProviderRespondToUserInputInput,
      payload: rawInput,
    });
    let metricProvider = "unknown";
    return yield* Effect.gen(function* () {
      const routed = yield* resolveRoutableSession({
        threadId: input.threadId,
        operation: "ProviderService.respondToUserInput",
        allowRecovery: true,
      });
      metricProvider = routed.adapter.provider;
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "respond-to-user-input",
        "provider.kind": routed.adapter.provider,
        "provider.thread_id": input.threadId,
        "provider.request_id": input.requestId,
      });
      yield* routed.adapter.respondToUserInput(routed.threadId, input.requestId, input.answers, {
        automatic: input.automatic,
      });
    }).pipe(
      withMetrics({
        counter: providerTurnsTotal,
        outcomeAttributes: () =>
          providerMetricAttributes(metricProvider, {
            operation: "user-input-response",
          }),
      }),
    );
  });

  const getCapabilities: ProviderServiceMethod<"getCapabilities"> = (instanceId) =>
    registry.getByInstance(instanceId).pipe(Effect.map((adapter) => adapter.capabilities));

  const getInstanceInfo: ProviderServiceMethod<"getInstanceInfo"> = (instanceId) =>
    registry.getInstanceInfo(instanceId);

  const rollbackConversation: ProviderServiceMethod<"rollbackConversation"> = Effect.fn(
    "rollbackConversation",
  )(function* (rawInput) {
    const input = yield* decodeInputOrValidationError({
      operation: "ProviderService.rollbackConversation",
      schema: ProviderRollbackConversationInput,
      payload: rawInput,
    });
    if (input.numTurns === 0) {
      return;
    }
    let metricProvider = "unknown";
    return yield* Effect.gen(function* () {
      const routed = yield* resolveRoutableSession({
        threadId: input.threadId,
        operation: "ProviderService.rollbackConversation",
        allowRecovery: true,
      });
      metricProvider = routed.adapter.provider;
      yield* Effect.annotateCurrentSpan({
        "provider.operation": "rollback-conversation",
        "provider.kind": routed.adapter.provider,
        "provider.thread_id": input.threadId,
        "provider.rollback_turns": input.numTurns,
      });
      if (routed.adapter.capabilities.threadRollback === false) {
        return yield* new ProviderAdapterRequestError({
          provider: routed.adapter.provider,
          method: "thread/rollback",
          detail: `Provider '${routed.adapter.provider}' does not support thread rollback.`,
        });
      }
      yield* routed.adapter.rollbackThread(routed.threadId, input.numTurns);
      yield* analytics.record("provider.conversation.rolled_back", {
        provider: routed.adapter.provider,
        turns: input.numTurns,
      });
    }).pipe(
      withMetrics({
        counter: providerTurnsTotal,
        outcomeAttributes: () =>
          providerMetricAttributes(metricProvider, {
            operation: "rollback",
          }),
      }),
    );
  });

  const forkSessionBinding: NonNullable<ProviderServiceMethod<"forkSessionBinding">> = Effect.fn(
    "ProviderService.forkSessionBinding",
  )(function* (input) {
    const existingTargetBinding = Option.getOrUndefined(
      yield* directory.getBinding(input.targetThreadId),
    );
    if (
      existingTargetBinding?.resumeCursor !== null &&
      existingTargetBinding?.resumeCursor !== undefined &&
      !isPendingForkResumeCursor(existingTargetBinding.resumeCursor)
    ) {
      const existingInstanceId = yield* requireBindingInstanceId(
        "ProviderService.forkSessionBinding",
        existingTargetBinding,
      );
      const existingAdapter = yield* registry.getByInstance(existingInstanceId);
      const pendingContextRecovery = readPendingContextRecovery(
        existingTargetBinding.runtimePayload,
        existingInstanceId,
      );
      const existingSession = (yield* existingAdapter.listSessions()).find(
        (session) => session.threadId === input.targetThreadId,
      );
      if (existingSession) {
        return {
          ...existingSession,
          providerInstanceId: existingInstanceId,
          ...(pendingContextRecovery !== undefined ? { pendingContextRecovery } : {}),
        };
      }
      const timestamp = yield* nowIso;
      const persistedModelSelection = readPersistedModelSelection(
        existingTargetBinding.runtimePayload,
      );
      const persistedCwd = readPersistedCwd(existingTargetBinding.runtimePayload);
      return {
        threadId: input.targetThreadId,
        provider: existingTargetBinding.provider,
        providerInstanceId: existingInstanceId,
        status: existingTargetBinding.status === "error" ? "error" : "closed",
        runtimeMode: existingTargetBinding.runtimeMode ?? input.runtimeMode,
        ...(persistedCwd ? { cwd: persistedCwd } : {}),
        ...(persistedModelSelection?.model ? { model: persistedModelSelection.model } : {}),
        resumeCursor: existingTargetBinding.resumeCursor,
        ...(pendingContextRecovery !== undefined ? { pendingContextRecovery } : {}),
        createdAt: timestamp,
        updatedAt: timestamp,
      } satisfies ProviderSession;
    }

    const sourceBinding = yield* directory.getBinding(input.sourceThreadId);
    if (Option.isNone(sourceBinding)) {
      return null;
    }
    const resumeCursor = forkResumeCursor(
      sourceBinding.value.provider,
      sourceBinding.value.resumeCursor,
    );
    if (resumeCursor === undefined) {
      return null;
    }
    const providerInstanceId = yield* requireBindingInstanceId(
      "ProviderService.forkSessionBinding",
      sourceBinding.value,
    );
    const adapter = yield* registry.getByInstance(providerInstanceId);
    const cwd = readPersistedCwd(sourceBinding.value.runtimePayload);
    const modelSelection = readPersistedModelSelection(sourceBinding.value.runtimePayload);
    if (adapter.capabilities.threadFork === false) {
      return yield* new ProviderAdapterRequestError({
        provider: adapter.provider,
        method: "thread/fork",
        detail: `Provider '${adapter.provider}' does not support thread forking.`,
      });
    }
    // The target's first turn can start before the fork runs, or while it
    // copies a long conversation. That live session owns the thread now:
    // binding a copy over it would resume the parent's conversation on the
    // next turn and drop everything the live turn did.
    const keepLiveTarget = Effect.fnUntraced(function* () {
      const live = (yield* adapter.listSessions()).find(
        (candidate) => candidate.threadId === input.targetThreadId,
      );
      if (live === undefined) return undefined;
      yield* Effect.logWarning("provider.fork.target-already-live", {
        sourceThreadId: input.sourceThreadId,
        targetThreadId: input.targetThreadId,
      });
      return { ...live, providerInstanceId };
    });
    const liveBeforeFork = yield* keepLiveTarget();
    if (liveBeforeFork) return liveBeforeFork;
    if (adapter.forkSession) {
      const session = yield* adapter.forkSession({
        sourceThreadId: input.sourceThreadId,
        targetThreadId: input.targetThreadId,
        sourceResumeCursor: sourceBinding.value.resumeCursor,
        providerInstanceId,
        runtimeMode: input.runtimeMode,
        ...(cwd ? { cwd } : {}),
        ...(modelSelection ? { modelSelection } : {}),
      });
      if (session.provider !== adapter.provider) {
        return yield* toValidationError(
          "ProviderService.forkSessionBinding",
          `Adapter/provider mismatch while forking thread '${input.sourceThreadId}'. Expected '${adapter.provider}', received '${session.provider}'.`,
        );
      }
      const liveAfterCopy = yield* keepLiveTarget();
      if (liveAfterCopy) return liveAfterCopy;
      const sessionWithInstance = {
        ...session,
        providerInstanceId,
      };
      const inheritedIntroduced = hasSollaIntroducedProvider(
        sourceBinding.value.runtimePayload,
        providerInstanceId,
      );
      const inheritedInstructionHash = readSollaInstructionHashForProvider(
        sourceBinding.value.runtimePayload,
        providerInstanceId,
      );
      const inheritedGlobalRulesHash = readSollaGlobalRulesHashForProvider(
        sourceBinding.value.runtimePayload,
        providerInstanceId,
      );
      const inheritedKnownTools = readSollaKnownToolsForProvider(
        sourceBinding.value.runtimePayload,
        providerInstanceId,
      );
      yield* upsertSessionBinding(sessionWithInstance, input.targetThreadId, {
        ...(modelSelection ? { modelSelection } : {}),
        sessionGeneration: NodeCrypto.randomUUID(),
        ...(inheritedIntroduced ? { sollaIntroducedProviders: [String(providerInstanceId)] } : {}),
        ...(inheritedInstructionHash !== undefined
          ? {
              sollaInstructionHashesByProvider: {
                [String(providerInstanceId)]: inheritedInstructionHash,
              },
            }
          : {}),
        ...(inheritedGlobalRulesHash !== undefined
          ? {
              sollaGlobalRulesHashesByProvider: {
                [String(providerInstanceId)]: inheritedGlobalRulesHash,
              },
            }
          : {}),
        ...(inheritedKnownTools !== undefined
          ? { sollaKnownToolsByProvider: { [String(providerInstanceId)]: inheritedKnownTools } }
          : {}),
        lastRuntimeEvent: "provider.forkSession",
        lastRuntimeEventAt: yield* nowIso,
      });
      return sessionWithInstance;
    }

    const forked = yield* startSession(input.targetThreadId, {
      threadId: input.targetThreadId,
      provider: sourceBinding.value.provider,
      providerInstanceId,
      ...(cwd ? { cwd } : {}),
      ...(modelSelection ? { modelSelection } : {}),
      resumeCursor,
      runtimeMode: input.runtimeMode,
    });
    const inheritedIntroduced = hasSollaIntroducedProvider(
      sourceBinding.value.runtimePayload,
      providerInstanceId,
    );
    const inheritedInstructionHash = readSollaInstructionHashForProvider(
      sourceBinding.value.runtimePayload,
      providerInstanceId,
    );
    const inheritedGlobalRulesHash = readSollaGlobalRulesHashForProvider(
      sourceBinding.value.runtimePayload,
      providerInstanceId,
    );
    const inheritedKnownTools = readSollaKnownToolsForProvider(
      sourceBinding.value.runtimePayload,
      providerInstanceId,
    );
    if (
      inheritedIntroduced ||
      inheritedInstructionHash !== undefined ||
      inheritedGlobalRulesHash !== undefined ||
      inheritedKnownTools !== undefined
    ) {
      yield* directory
        .upsert({
          threadId: input.targetThreadId,
          provider: forked.provider,
          providerInstanceId,
          runtimeMode: forked.runtimeMode,
          runtimePayload: {
            ...(inheritedIntroduced
              ? { sollaIntroducedProviders: [String(providerInstanceId)] }
              : {}),
            ...(inheritedInstructionHash !== undefined
              ? {
                  sollaInstructionHashesByProvider: {
                    [String(providerInstanceId)]: inheritedInstructionHash,
                  },
                }
              : {}),
            ...(inheritedGlobalRulesHash !== undefined
              ? {
                  sollaGlobalRulesHashesByProvider: {
                    [String(providerInstanceId)]: inheritedGlobalRulesHash,
                  },
                }
              : {}),
            ...(inheritedKnownTools !== undefined
              ? {
                  sollaKnownToolsByProvider: { [String(providerInstanceId)]: inheritedKnownTools },
                }
              : {}),
          },
        })
        .pipe(Effect.ignore);
    }
    return forked;
  });

  yield* Effect.addFinalizer(() =>
    runStopAll().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("failed to stop provider service", {
          errorTag: causeErrorTag(cause),
        }),
      ),
    ),
  );

  const replayStoredTranscript = Effect.fn("ProviderService.replayStoredTranscript")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly providerInstanceId: ProviderInstanceId;
    }) {
      const binding = Option.getOrUndefined(yield* directory.getBinding(input.threadId));
      if (
        !binding ||
        binding.providerInstanceId !== input.providerInstanceId ||
        binding.provider !== "muse"
      )
        return 0;
      const saved = binding.resumeCursor;
      const sessionId =
        typeof saved === "string"
          ? saved
          : typeof saved === "object" &&
              saved !== null &&
              "sessionId" in saved &&
              typeof saved.sessionId === "string"
            ? saved.sessionId
            : null;
      if (!sessionId?.trim()) return 0;
      const adapter = yield* registry.getByInstance(input.providerInstanceId);
      if (adapter.provider !== binding.provider || !adapter.replayStoredTranscript) return 0;
      return yield* adapter.replayStoredTranscript({ threadId: input.threadId, sessionId });
    },
  );

  const discardSessionHistory = Effect.fn("ProviderService.discardSessionHistory")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly sourceMessageId: MessageId | null;
      readonly reason?: string;
    }) {
      const binding = Option.getOrUndefined(yield* directory.getBinding(input.threadId));
      if (binding === undefined) return false;
      const instanceId = binding.providerInstanceId;
      if (instanceId === undefined) return false;
      // Compaction keeps the session and everything the model learned in it;
      // a reset keeps only a digest. Try the provider's own compaction first
      // and fall through to the reset only when it is unavailable or fails
      // (a single tool result larger than the window fails both, and the
      // recovery prompt then names it so the fresh session does not repeat it).
      const adapter = yield* registry
        .getByInstance(instanceId)
        .pipe(Effect.catchCause(() => Effect.succeed(undefined)));
      if (adapter?.compactSessionHistory !== undefined) {
        const compacted = yield* adapter.compactSessionHistory(input.threadId).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("ProviderService.compactSessionHistory.failed", {
              threadId: input.threadId,
              providerInstanceId: instanceId,
              cause: Cause.pretty(cause),
            }).pipe(Effect.as(false)),
          ),
        );
        if (compacted) return "compacted" as const;
      }
      yield* stopSession({ threadId: input.threadId }).pipe(Effect.ignore);
      const cwd = readPersistedCwd(binding.runtimePayload);
      const modelSelection = readPersistedModelSelection(binding.runtimePayload);
      const existing = readPendingContextRecovery(binding.runtimePayload, instanceId);
      yield* persistPendingContextRecovery({
        threadId: input.threadId,
        provider: binding.provider,
        providerInstanceId: instanceId,
        runtimeMode: binding.runtimeMode ?? "full-access",
        ...(cwd !== undefined ? { cwd } : {}),
        ...(modelSelection !== undefined ? { modelSelection } : {}),
        sourceMessageId: input.sourceMessageId,
        ...(existing !== undefined ? { existing } : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      });
      return "discarded" as const;
    },
  );

  const compactIdleSession: ProviderServiceMethod<"compactIdleSession"> = Effect.fn(
    "ProviderService.compactIdleSession",
  )(function* (input) {
    const binding = Option.getOrUndefined(yield* directory.getBinding(input.threadId));
    const instanceId = binding?.providerInstanceId;
    if (instanceId === undefined) return false;
    const adapter = yield* registry
      .getByInstance(instanceId)
      .pipe(Effect.catchCause(() => Effect.succeed(undefined)));
    // Checked before recovery, so a provider with nothing to compact is not
    // started just to be told so.
    if (adapter?.compactIdleSession === undefined) return false;
    const routed = yield* resolveRoutableSession({
      threadId: input.threadId,
      operation: "ProviderService.compactIdleSession",
      allowRecovery: true,
    });
    const compact = routed.adapter.compactIdleSession;
    return compact === undefined ? false : yield* compact(routed.threadId);
  });

  return {
    startSession,
    replayStoredTranscript,
    sendTurn,
    interruptTurn,
    promoteQueuedTurn,
    promoteWaitingTurn,
    stopTask,
    respondToRequest,
    respondToUserInput,
    stopSession,
    discardSessionHistory,
    compactIdleSession,
    listSessions,
    getCapabilities,
    getInstanceInfo,
    rollbackConversation,
    forkSessionBinding,
    // Each access creates a fresh PubSub subscription so that multiple
    // consumers (ProviderRuntimeIngestion, CheckpointReactor, etc.) each
    // independently receive all runtime events.
    get streamEvents(): ProviderServiceMethod<"streamEvents"> {
      return Stream.fromPubSub(runtimeEventPubSub);
    },
  } satisfies ProviderService.ProviderService["Service"];
});

export const ProviderServiceLive = Layer.effect(
  ProviderService.ProviderService,
  makeProviderService(),
);

export function makeProviderServiceLive(options?: ProviderServiceLiveOptions) {
  return Layer.effect(ProviderService.ProviderService, makeProviderService(options));
}
