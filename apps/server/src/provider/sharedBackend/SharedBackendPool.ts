/**
 * SharedBackendPool — manages one warm shared provider session (`SharedBackendSessionHost`),
 * its `SharedThreadMultiplexer`, scoped `shared-backend-mux` MCP credential,
 * event-driven dispatch loop (zero polling/sleeps), crash/401/429 recovery,
 * live token/cache telemetry, and `ProviderRuntimeEvent` translation.
 *
 * @module provider/sharedBackend/SharedBackendPool
 */
import {
  EventId,
  RuntimeItemId,
  RuntimeTaskId,
  ThreadId,
  type ProviderRuntimeEvent,
  type ProviderTurnUsage,
  type SharedBackendPoolId,
  type SharedBackendPoolState,
  type ThreadTokenUsageSnapshot,
  type TurnId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";

import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import { SharedBackendMuxBroker } from "./SharedBackendMuxBroker.ts";
import {
  makeSharedThreadMultiplexer,
  type MigratedMuxTurnEntry,
  type SharedThreadMultiplexerShape,
} from "./SharedThreadMultiplexer.ts";
import {
  buildDispatchPrompt,
  buildSharedBackendSystemPrompt,
  SHARED_BACKEND_MCP_SERVER_NAME,
} from "./sharedBackendPrompt.ts";
import {
  SharedBackendHostError,
  type SharedBackendHostUsage,
  type SharedBackendPoolKey,
  type SharedBackendPoolSnapshotSlice,
  type SharedBackendSessionHost,
  type SharedBackendSessionHostFactory,
  type SharedMuxTurnOutcome,
  type SharedMuxTurnSubmission,
} from "./types.ts";

const DEFAULT_MAX_CRASH_RETRIES = 2;
const DEFAULT_MAX_STALLED_CONTINUATIONS = 3;
/** Share of the model's context window a pool may fill before it rotates. */
const CONTEXT_WINDOW_ROTATION_SHARE = 0.8;

/**
 * Context size at which a pool rotates: the configured threshold, lowered to
 * 80% of the model's window when the provider reports one, so a small-window
 * model rotates before its own compaction rewrites the shared session.
 */
export function effectiveContextRotationTokens(
  configured: number,
  contextLimitTokens: number | null,
): number {
  if (contextLimitTokens === null || contextLimitTokens <= 0) return configured;
  return Math.min(configured, Math.floor(contextLimitTokens * CONTEXT_WINDOW_ROTATION_SHARE));
}

export interface SharedBackendPoolCallbacks {
  readonly emitRuntimeEvent: (event: ProviderRuntimeEvent) => Effect.Effect<void>;
  readonly onSnapshotChanged: () => Effect.Effect<void>;
  readonly onRotationThresholdReached: (poolId: SharedBackendPoolId) => Effect.Effect<void>;
  readonly onPoolClosed: (poolId: SharedBackendPoolId) => Effect.Effect<void>;
}

export interface CreateSharedBackendPoolInput {
  readonly poolId: SharedBackendPoolId;
  readonly poolKey: SharedBackendPoolKey;
  readonly initialMaxActiveThreads: number;
  readonly contextRotationTokens: number;
  readonly allowedRoots: ReadonlyArray<string>;
  readonly hostFactory: SharedBackendSessionHostFactory;
  readonly callbacks: SharedBackendPoolCallbacks;
  readonly maxCrashRetries?: number | undefined;
  readonly maxStalledContinuations?: number | undefined;
}

export interface SharedBackendPoolShape {
  readonly poolId: SharedBackendPoolId;
  readonly poolKey: SharedBackendPoolKey;
  readonly multiplexer: SharedThreadMultiplexerShape;
  readonly submitTurn: (
    submission: SharedMuxTurnSubmission,
    existingCompletion?: Deferred.Deferred<SharedMuxTurnOutcome>,
  ) => Effect.Effect<{
    readonly phase: "active" | "queued";
    readonly queuePosition: number | null;
    readonly queueDepth: number;
    readonly completion: Deferred.Deferred<SharedMuxTurnOutcome>;
  }>;
  readonly setMaxActiveThreads: (nextLimit: number) => Effect.Effect<void>;
  readonly setContextRotationTokens: (threshold: number) => Effect.Effect<void>;
  /**
   * Stops admitting new turns to this pool, extracts all queued turns for
   * migration to a successor pool, and schedules automatic closure as soon as
   * `activeThreadIds.length === 0`.
   */
  readonly beginDraining: (
    mode: "draining" | "rotating",
    options?: { readonly extractQueued?: boolean },
  ) => Effect.Effect<{
    readonly migratedSubmissions: ReadonlyArray<SharedMuxTurnSubmission>;
    readonly migratedEntries: ReadonlyArray<MigratedMuxTurnEntry>;
    readonly activeCount: number;
    readonly queuedCount: number;
  }>;
  readonly cancelThread: (
    threadId: ThreadId,
    reason?: string,
  ) => Effect.Effect<{
    readonly cancelled: boolean;
    readonly wasActive: boolean;
  }>;
  readonly hasThread: (threadId: ThreadId) => Effect.Effect<boolean>;
  readonly getActiveTurnId: (threadId: ThreadId) => Effect.Effect<TurnId | undefined>;
  readonly isAcceptingAdmissions: () => Effect.Effect<boolean>;
  readonly isClosed: () => Effect.Effect<boolean>;
  readonly getSnapshot: () => Effect.Effect<SharedBackendPoolSnapshotSlice>;
  readonly awaitClosed: Effect.Effect<void>;
  readonly close: (options?: { readonly failPendingReason?: string }) => Effect.Effect<void>;
}

interface PoolRuntimeState {
  readonly state: SharedBackendPoolState;
  readonly closed: boolean;
  readonly startedAt: string | null;
  readonly updatedAt: string;
  readonly lastError: string | null;
  readonly contextTokens: number | null;
  readonly contextLimitTokens: number | null;
  readonly cacheHitRate: number | null;
  readonly contextRotationTokens: number;
  readonly rotationTriggered: boolean;
  readonly allowedRoots: ReadonlySet<string>;
}

export const makeSharedBackendPool = Effect.fn("SharedBackendPool.make")(function* (
  input: CreateSharedBackendPoolInput,
): Effect.fn.Return<SharedBackendPoolShape, never, SharedBackendMuxBroker> {
  const muxBroker = yield* SharedBackendMuxBroker;
  const mcpRegistryOpt = yield* Effect.serviceOption(McpSessionRegistry.McpSessionRegistry);
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const createdAt = yield* nowIso;

  const maxCrashRetries = input.maxCrashRetries ?? DEFAULT_MAX_CRASH_RETRIES;
  const maxStalledContinuations =
    input.maxStalledContinuations ?? DEFAULT_MAX_STALLED_CONTINUATIONS;

  const runtimeRef = yield* Ref.make<PoolRuntimeState>({
    state: "idle",
    closed: false,
    startedAt: null,
    updatedAt: createdAt,
    lastError: null,
    contextTokens: null,
    contextLimitTokens: null,
    cacheHitRate: null,
    contextRotationTokens: input.contextRotationTokens,
    rotationTriggered: false,
    allowedRoots: new Set([input.poolKey.trustBoundary.anchorCwd, ...input.allowedRoots]),
  });

  const closedDeferred = yield* Deferred.make<void>();
  const wakeQueue = yield* Queue.unbounded<"wake" | "stop">();
  let eventSequence = 0;
  let host: SharedBackendSessionHost | undefined;
  let mcpCredential: McpSessionRegistry.McpIssuedCredential | undefined;
  let hasSentInitialPrompt = false;
  let recoveryPending = false;
  let latestHostUsage: SharedBackendHostUsage | null = null;
  let attributedUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    thoughtTokens: 0,
  };
  const turnsWithProgressTask = new Set<string>();

  const claimTurnUsageDelta = (): {
    readonly rawUsage: {
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly cacheReadTokens: number;
      readonly cacheWriteTokens: number;
      readonly thinkingTokens: number;
      readonly totalTokens: number;
    };
    readonly turnUsage: ProviderTurnUsage;
    readonly contextSnapshot: ThreadTokenUsageSnapshot | null;
  } | null => {
    if (latestHostUsage === null) return null;
    const inputTokens = Math.max(
      0,
      Math.round(latestHostUsage.inputTokens - attributedUsage.inputTokens),
    );
    const outputTokens = Math.max(
      0,
      Math.round(latestHostUsage.outputTokens - attributedUsage.outputTokens),
    );
    const cacheReadTokens = Math.max(
      0,
      Math.round(latestHostUsage.cachedReadTokens - attributedUsage.cachedReadTokens),
    );
    const cacheWriteTokens = Math.max(
      0,
      Math.round(latestHostUsage.cachedWriteTokens - attributedUsage.cachedWriteTokens),
    );
    const thinkingTokens = Math.max(
      0,
      Math.round(latestHostUsage.thoughtTokens - attributedUsage.thoughtTokens),
    );
    const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
    if (totalTokens === 0) return null;

    attributedUsage = {
      inputTokens: Math.max(attributedUsage.inputTokens, latestHostUsage.inputTokens),
      outputTokens: Math.max(attributedUsage.outputTokens, latestHostUsage.outputTokens),
      cachedReadTokens: Math.max(
        attributedUsage.cachedReadTokens,
        latestHostUsage.cachedReadTokens,
      ),
      cachedWriteTokens: Math.max(
        attributedUsage.cachedWriteTokens,
        latestHostUsage.cachedWriteTokens,
      ),
      thoughtTokens: Math.max(attributedUsage.thoughtTokens, latestHostUsage.thoughtTokens),
    };

    const reasoningTokens = Math.min(thinkingTokens, outputTokens);
    const modelName = input.poolKey.modelSelection.model.trim();
    const turnUsage: ProviderTurnUsage = {
      inputTokens,
      cachedInputTokens: cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
      ...(modelName.length > 0 ? { model: modelName } : {}),
    };
    const usedTokens = latestHostUsage.contextTokens ?? 0;
    const contextSnapshot: ThreadTokenUsageSnapshot | null =
      usedTokens > 0
        ? {
            usedTokens,
            ...(latestHostUsage.contextLimitTokens !== null &&
            latestHostUsage.contextLimitTokens > 0
              ? { maxTokens: latestHostUsage.contextLimitTokens }
              : {}),
            inputTokens,
            cachedInputTokens: cacheReadTokens,
            outputTokens,
            reasoningOutputTokens: reasoningTokens,
            lastUsedTokens: usedTokens,
            lastInputTokens: inputTokens,
            lastCachedInputTokens: cacheReadTokens,
            lastOutputTokens: outputTokens,
            lastReasoningOutputTokens: reasoningTokens,
          }
        : null;
    return {
      rawUsage: {
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        thinkingTokens: reasoningTokens,
        totalTokens,
      },
      turnUsage,
      contextSnapshot,
    };
  };

  const nextEventId = (kind: string, threadId: ThreadId, turnId: TurnId): EventId =>
    EventId.make(`shared-mux:${input.poolId}:${threadId}:${turnId}:${kind}:${++eventSequence}`);

  const baseEventFields = (threadId: ThreadId, turnId: TurnId, createdAtIso: string) => ({
    provider: input.poolKey.driverKind,
    providerInstanceId: input.poolKey.instanceId,
    threadId,
    turnId,
    createdAt: createdAtIso,
  });

  const signalWake = () => Queue.offer(wakeQueue, "wake").pipe(Effect.ignore);

  const issuePoolMcpCredential = Effect.fn("SharedBackendPool.issuePoolMcpCredential")(
    function* () {
      const request: McpSessionRegistry.McpCredentialRequest = {
        threadId: ThreadId.make(`shared-backend-pool:${input.poolId}`),
        providerInstanceId: input.poolKey.instanceId,
        capabilities: new Set(McpSessionRegistry.SHARED_BACKEND_MUX_MCP_CAPABILITIES),
      };
      if (Option.isSome(mcpRegistryOpt)) {
        return yield* mcpRegistryOpt.value.issue(request);
      }
      return yield* McpSessionRegistry.issueActiveMcpCredential(request);
    },
  );

  const revokePoolMcpCredential = Effect.fn("SharedBackendPool.revokePoolMcpCredential")(function* (
    providerSessionId: string,
  ) {
    yield* muxBroker.unregister(providerSessionId);
    if (Option.isSome(mcpRegistryOpt)) {
      yield* mcpRegistryOpt.value.revokeProviderSession(providerSessionId);
    } else {
      yield* McpSessionRegistry.revokeActiveMcpProviderSession(providerSessionId);
    }
  });

  const touchPoolMcpCredential = Effect.fn("SharedBackendPool.touchPoolMcpCredential")(function* (
    providerSessionId: string,
  ) {
    if (Option.isSome(mcpRegistryOpt)) {
      yield* mcpRegistryOpt.value.touchProviderSession(providerSessionId);
    } else {
      yield* McpSessionRegistry.touchActiveMcpProviderSession(providerSessionId);
    }
  });

  const multiplexer = yield* makeSharedThreadMultiplexer({
    poolId: input.poolId,
    instanceId: input.poolKey.instanceId,
    initialMaxActiveThreads: input.initialMaxActiveThreads,
    callbacks: {
      onAdmitted: (submission) =>
        Effect.gen(function* () {
          const ts = yield* nowIso;
          yield* input.callbacks.emitRuntimeEvent({
            ...baseEventFields(submission.threadId, submission.turnId, ts),
            eventId: nextEventId("turn.started", submission.threadId, submission.turnId),
            type: "turn.started",
            payload: {
              model: input.poolKey.modelSelection.model,
            },
          });
          yield* signalWake();
        }),
      onUpdate: ({ submission, progress, at }) =>
        Effect.gen(function* () {
          const taskKey = `${submission.threadId}:${submission.turnId}`;
          turnsWithProgressTask.add(taskKey);
          yield* input.callbacks.emitRuntimeEvent({
            ...baseEventFields(submission.threadId, submission.turnId, at),
            eventId: nextEventId("task.progress", submission.threadId, submission.turnId),
            type: "task.progress",
            payload: {
              taskId: RuntimeTaskId.make(`shared-mux:${submission.turnId}`),
              title: "Shared backend progress",
              description: progress,
              summary: progress,
            },
          });
        }),
      onCompleted: ({ submission, response, summary, at }) =>
        Effect.gen(function* () {
          const taskKey = `${submission.threadId}:${submission.turnId}`;
          if (turnsWithProgressTask.delete(taskKey)) {
            yield* input.callbacks.emitRuntimeEvent({
              ...baseEventFields(submission.threadId, submission.turnId, at),
              eventId: nextEventId("task.completed", submission.threadId, submission.turnId),
              type: "task.completed",
              payload: {
                taskId: RuntimeTaskId.make(`shared-mux:${submission.turnId}`),
                status: "completed",
                summary: summary ?? "Completed",
              },
            });
          }
          const itemId = RuntimeItemId.make(`${submission.turnId}:assistant:0`);
          yield* input.callbacks.emitRuntimeEvent({
            ...baseEventFields(submission.threadId, submission.turnId, at),
            eventId: nextEventId("content.delta", submission.threadId, submission.turnId),
            itemId,
            type: "content.delta",
            payload: {
              streamKind: "assistant_text",
              delta: response,
            },
          });
          yield* input.callbacks.emitRuntimeEvent({
            ...baseEventFields(submission.threadId, submission.turnId, at),
            eventId: nextEventId("item.completed", submission.threadId, submission.turnId),
            itemId,
            type: "item.completed",
            payload: {
              itemType: "assistant_message",
              status: "completed",
            },
          });
          const claimedUsage = claimTurnUsageDelta();
          if (claimedUsage?.contextSnapshot) {
            yield* input.callbacks.emitRuntimeEvent({
              ...baseEventFields(submission.threadId, submission.turnId, at),
              eventId: nextEventId(
                "thread.token-usage.updated",
                submission.threadId,
                submission.turnId,
              ),
              type: "thread.token-usage.updated",
              payload: {
                usage: claimedUsage.contextSnapshot,
              },
            });
          }
          yield* input.callbacks.emitRuntimeEvent({
            ...baseEventFields(submission.threadId, submission.turnId, at),
            eventId: nextEventId("turn.completed", submission.threadId, submission.turnId),
            type: "turn.completed",
            payload: {
              state: "completed",
              ...(claimedUsage
                ? {
                    usage: claimedUsage.rawUsage,
                    turnUsage: claimedUsage.turnUsage,
                  }
                : {}),
            },
          });
          yield* signalWake();
        }),
      onCancelled: ({ submission, reason, at }) =>
        Effect.gen(function* () {
          const taskKey = `${submission.threadId}:${submission.turnId}`;
          if (turnsWithProgressTask.delete(taskKey)) {
            yield* input.callbacks.emitRuntimeEvent({
              ...baseEventFields(submission.threadId, submission.turnId, at),
              eventId: nextEventId("task.completed", submission.threadId, submission.turnId),
              type: "task.completed",
              payload: {
                taskId: RuntimeTaskId.make(`shared-mux:${submission.turnId}`),
                status: "stopped",
                summary: reason,
              },
            });
          }
          yield* input.callbacks.emitRuntimeEvent({
            ...baseEventFields(submission.threadId, submission.turnId, at),
            eventId: nextEventId("turn.completed", submission.threadId, submission.turnId),
            type: "turn.completed",
            payload: {
              state: "interrupted",
              errorMessage: reason,
            },
          });
          yield* signalWake();
        }),
      onFailed: ({ submission, errorMessage, at }) =>
        Effect.gen(function* () {
          const taskKey = `${submission.threadId}:${submission.turnId}`;
          if (turnsWithProgressTask.delete(taskKey)) {
            yield* input.callbacks.emitRuntimeEvent({
              ...baseEventFields(submission.threadId, submission.turnId, at),
              eventId: nextEventId("task.completed", submission.threadId, submission.turnId),
              type: "task.completed",
              payload: {
                taskId: RuntimeTaskId.make(`shared-mux:${submission.turnId}`),
                status: "failed",
                summary: errorMessage,
              },
            });
          }
          yield* input.callbacks.emitRuntimeEvent({
            ...baseEventFields(submission.threadId, submission.turnId, at),
            eventId: nextEventId("runtime.error", submission.threadId, submission.turnId),
            type: "runtime.error",
            payload: {
              message: errorMessage,
            },
          });
          yield* input.callbacks.emitRuntimeEvent({
            ...baseEventFields(submission.threadId, submission.turnId, at),
            eventId: nextEventId("turn.completed", submission.threadId, submission.turnId),
            type: "turn.completed",
            payload: {
              state: "failed",
              errorMessage,
            },
          });
        }),
      onRoutingViolation: ({ kind, threadId, detail }) =>
        Effect.logWarning("shared-backend.multiplexer.routing-violation", {
          poolId: input.poolId,
          kind,
          threadId,
          detail,
        }),
      onStateChanged: () =>
        Effect.gen(function* () {
          const ts = yield* nowIso;
          yield* Ref.update(runtimeRef, (current) => ({ ...current, updatedAt: ts }));
          yield* input.callbacks.onSnapshotChanged();
        }),
    },
  });

  const handleHostUsage = Effect.fn("SharedBackendPool.handleHostUsage")(function* (
    usage: SharedBackendHostUsage,
  ) {
    latestHostUsage = usage;
    const ts = yield* nowIso;
    const shouldRotate = yield* Ref.modify(runtimeRef, (current) => {
      const nextContextTokens = usage.contextTokens ?? current.contextTokens;
      const nextContextLimit = usage.contextLimitTokens ?? current.contextLimitTokens;
      const nextCacheHitRate = usage.cacheHitRate ?? current.cacheHitRate;
      const hitThreshold =
        !current.closed &&
        !current.rotationTriggered &&
        current.state !== "draining" &&
        current.state !== "rotating" &&
        nextContextTokens !== null &&
        nextContextTokens >=
          effectiveContextRotationTokens(current.contextRotationTokens, nextContextLimit);
      return [
        hitThreshold,
        {
          ...current,
          contextTokens: nextContextTokens,
          contextLimitTokens: nextContextLimit,
          cacheHitRate: nextCacheHitRate,
          rotationTriggered: current.rotationTriggered || hitThreshold,
          updatedAt: ts,
        },
      ] as const;
    });
    yield* input.callbacks.onSnapshotChanged();
    if (shouldRotate) {
      yield* input.callbacks.onRotationThresholdReached(input.poolId);
    }
  });

  const tearDownHostOnly = Effect.fn("SharedBackendPool.tearDownHostOnly")(function* () {
    const currentHost = host;
    host = undefined;
    hasSentInitialPrompt = false;
    latestHostUsage = null;
    attributedUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      thoughtTokens: 0,
    };
    if (currentHost) {
      yield* currentHost.close.pipe(Effect.ignore);
    }
  });

  const ensureHostStarted = Effect.fn("SharedBackendPool.ensureHostStarted")(function* () {
    if ((yield* Ref.get(runtimeRef)).closed) {
      return yield* new SharedBackendHostError({
        driverKind: input.poolKey.driverKind,
        message: "Shared Backend pool closed before host startup.",
        retryable: false,
        code: "SESSION_CLOSED",
      });
    }
    if (host !== undefined) {
      if (mcpCredential) {
        yield* touchPoolMcpCredential(mcpCredential.config.providerSessionId);
      }
      return host;
    }

    const ts = yield* nowIso;
    yield* Ref.update(
      runtimeRef,
      (current): PoolRuntimeState => ({
        ...current,
        state:
          current.state === "draining" || current.state === "rotating"
            ? current.state
            : ("starting" as const),
        updatedAt: ts,
      }),
    );
    yield* input.callbacks.onSnapshotChanged();

    if (!mcpCredential) {
      const issued = yield* issuePoolMcpCredential();
      if (!issued) {
        return yield* new SharedBackendHostError({
          driverKind: input.poolKey.driverKind,
          message:
            "Cannot start Shared Backend pool because the MCP session registry is unavailable.",
          retryable: false,
          code: "MCP_REGISTRY_UNAVAILABLE",
        });
      }
      if ((yield* Ref.get(runtimeRef)).closed) {
        yield* revokePoolMcpCredential(issued.config.providerSessionId).pipe(Effect.ignore);
        return yield* new SharedBackendHostError({
          driverKind: input.poolKey.driverKind,
          message: "Shared Backend pool closed while issuing MCP credential.",
          retryable: false,
          code: "SESSION_CLOSED",
        });
      }
      mcpCredential = issued;
      yield* muxBroker.register({
        poolId: input.poolId,
        providerSessionId: issued.config.providerSessionId,
        multiplexer,
      });
    }

    const runtimeState = yield* Ref.get(runtimeRef);
    if (runtimeState.closed) {
      const staleCred = mcpCredential;
      mcpCredential = undefined;
      if (staleCred) {
        yield* revokePoolMcpCredential(staleCred.config.providerSessionId).pipe(Effect.ignore);
      }
      return yield* new SharedBackendHostError({
        driverKind: input.poolKey.driverKind,
        message: "Shared Backend pool closed before starting host.",
        retryable: false,
        code: "SESSION_CLOSED",
      });
    }
    const allowedRoots = [...runtimeState.allowedRoots];
    const systemPromptAppend = buildSharedBackendSystemPrompt({
      poolId: input.poolId,
      anchorCwd: input.poolKey.trustBoundary.anchorCwd,
      allowedRoots,
      mcpServerName: SHARED_BACKEND_MCP_SERVER_NAME,
      providerSubagentTools: input.hostFactory.forbiddenSubagentTools,
    });

    const startedHost = yield* input.hostFactory.start({
      poolId: input.poolId,
      instanceId: input.poolKey.instanceId,
      anchorCwd: input.poolKey.trustBoundary.anchorCwd,
      allowedRoots,
      modelSelection: input.poolKey.modelSelection,
      runtimeMode: input.poolKey.trustBoundary.runtimeMode,
      interactionMode: input.poolKey.trustBoundary.interactionMode,
      mcpServer: {
        name: SHARED_BACKEND_MCP_SERVER_NAME,
        url: mcpCredential.config.endpoint,
        authorizationHeader: mcpCredential.config.authorizationHeader,
      },
      mcpCredential: mcpCredential.config,
      systemPromptAppend,
      disableSubagents: true,
      onUsage: handleHostUsage,
      onForbiddenToolAttempt: ({ toolName, denied }) =>
        Effect.logWarning("shared-backend.subagent-tool-attempt", {
          poolId: input.poolId,
          toolName,
          denied,
        }),
      onUnexpectedExit: (detail) =>
        Effect.logWarning("shared-backend.host.unexpected-exit", {
          poolId: input.poolId,
          detail,
        }).pipe(Effect.andThen(signalWake())),
    });

    // Re-check `closed` after `hostFactory.start()` completes: if `finalizeClosed()`
    // ran concurrently while `start()` was in flight, close `startedHost` immediately
    // so it can never leak.
    if ((yield* Ref.get(runtimeRef)).closed) {
      yield* startedHost.close.pipe(Effect.ignore);
      const staleCred = mcpCredential;
      mcpCredential = undefined;
      if (staleCred) {
        yield* revokePoolMcpCredential(staleCred.config.providerSessionId).pipe(Effect.ignore);
      }
      return yield* new SharedBackendHostError({
        driverKind: input.poolKey.driverKind,
        message: "Shared Backend pool closed while host startup was in flight.",
        retryable: false,
        code: "SESSION_CLOSED",
      });
    }

    host = startedHost;
    const readyTs = yield* nowIso;
    yield* Ref.update(
      runtimeRef,
      (current): PoolRuntimeState => ({
        ...current,
        state:
          current.state === "draining" || current.state === "rotating"
            ? current.state
            : ("active" as const),
        startedAt: current.startedAt ?? readyTs,
        updatedAt: readyTs,
        lastError: null,
      }),
    );
    yield* input.callbacks.onSnapshotChanged();
    return startedHost;
  });

  const finalizeClosed = Effect.fn("SharedBackendPool.finalizeClosed")(function* (options?: {
    readonly failPendingReason?: string;
    readonly errorState?: string;
  }) {
    const alreadyClosed = yield* Ref.modify(runtimeRef, (current) => {
      if (current.closed) return [true, current] as const;
      return [
        false,
        {
          ...current,
          closed: true,
          state: options?.errorState !== undefined ? ("error" as const) : current.state,
          lastError: options?.errorState ?? current.lastError,
        },
      ] as const;
    });
    if (alreadyClosed) return;

    if (options?.failPendingReason !== undefined) {
      yield* multiplexer.failAllPending(options.failPendingReason);
    }

    yield* tearDownHostOnly();

    const cred = mcpCredential;
    mcpCredential = undefined;
    if (cred) {
      yield* revokePoolMcpCredential(cred.config.providerSessionId).pipe(Effect.ignore);
    }

    yield* Queue.offer(wakeQueue, "stop").pipe(Effect.ignore);
    yield* Deferred.succeed(closedDeferred, undefined).pipe(Effect.ignore);
    yield* input.callbacks.onPoolClosed(input.poolId);
    yield* input.callbacks.onSnapshotChanged();
  });

  const runDispatchLoop = Effect.gen(function* () {
    let crashRetries = 0;
    let stalledContinuations = 0;

    while (true) {
      const batch = yield* Queue.takeAll(wakeQueue);
      if (batch.includes("stop")) {
        break;
      }

      const runtimeState = yield* Ref.get(runtimeRef);
      if (runtimeState.closed) {
        break;
      }

      const snap = yield* multiplexer.getSnapshot();
      if (snap.activeThreadIds.length === 0) {
        if (
          (runtimeState.state === "draining" || runtimeState.state === "rotating") &&
          snap.queuedThreadIds.length === 0
        ) {
          yield* finalizeClosed();
          break;
        }
        if (runtimeState.state === "active") {
          const ts = yield* nowIso;
          yield* Ref.update(
            runtimeRef,
            (current): PoolRuntimeState => ({
              ...current,
              state: "idle",
              updatedAt: ts,
            }),
          );
          yield* input.callbacks.onSnapshotChanged();
        }
        continue;
      }

      // Active work exists: transition to active (unless draining/rotating) and dispatch.
      if (runtimeState.state === "idle") {
        const ts = yield* nowIso;
        yield* Ref.update(
          runtimeRef,
          (current): PoolRuntimeState => ({
            ...current,
            state: "active",
            updatedAt: ts,
          }),
        );
        yield* input.callbacks.onSnapshotChanged();
      }

      const completedBefore = snap.completedTurns;
      const dispatchMode = recoveryPending
        ? ("recovery" as const)
        : hasSentInitialPrompt
          ? ("continuation" as const)
          : ("initial" as const);
      const promptText = buildDispatchPrompt({
        mode: dispatchMode,
        activeThreadIds: snap.activeThreadIds,
        queuedCount: snap.queuedThreadIds.length,
        maxActiveThreads: snap.maxActiveThreads,
      });

      const dispatchResult = yield* ensureHostStarted().pipe(
        Effect.flatMap((liveHost) => {
          hasSentInitialPrompt = true;
          recoveryPending = false;
          return liveHost.sendPrompt(promptText);
        }),
        Effect.result,
      );

      if (dispatchResult._tag === "Success") {
        crashRetries = 0;
        const afterSnap = yield* multiplexer.getSnapshot();
        const afterRuntime = yield* Ref.get(runtimeRef);
        if (afterRuntime.closed) break;

        if (afterSnap.activeThreadIds.length === 0) {
          if (
            (afterRuntime.state === "draining" || afterRuntime.state === "rotating") &&
            afterSnap.queuedThreadIds.length === 0
          ) {
            yield* finalizeClosed();
            break;
          }
          const ts = yield* nowIso;
          yield* Ref.update(
            runtimeRef,
            (current): PoolRuntimeState => ({
              ...current,
              state: "idle",
              updatedAt: ts,
            }),
          );
          yield* input.callbacks.onSnapshotChanged();
          continue;
        }

        if (afterSnap.completedTurns > completedBefore) {
          stalledContinuations = 0;
          yield* signalWake();
        } else {
          stalledContinuations += 1;
          if (stalledContinuations <= maxStalledContinuations) {
            yield* signalWake();
          } else {
            yield* finalizeClosed({
              failPendingReason:
                "Shared Backend session returned repeatedly without completing active threads.",
              errorState:
                "Shared Backend session stalled without completing active multiplexed threads.",
            });
            break;
          }
        }
        continue;
      }

      const hostErr = dispatchResult.failure;
      const afterErrRuntime = yield* Ref.get(runtimeRef);
      if (afterErrRuntime.closed) break;

      if (hostErr.retryable && crashRetries < maxCrashRetries) {
        crashRetries += 1;
        stalledContinuations = 0;
        yield* Effect.logWarning("shared-backend.pool.recovering-after-transient-failure", {
          poolId: input.poolId,
          attempt: crashRetries,
          maxCrashRetries,
          code: hostErr.code ?? null,
          message: hostErr.message,
        });
        yield* tearDownHostOnly();
        const toRedispatch = yield* multiplexer.markAllActiveForRedispatch();
        if (toRedispatch.length > 0) {
          recoveryPending = true;
          yield* signalWake();
        } else if (afterErrRuntime.state === "draining" || afterErrRuntime.state === "rotating") {
          yield* finalizeClosed();
          break;
        }
        continue;
      }

      yield* Effect.logError("shared-backend.pool.unrecoverable-failure", {
        poolId: input.poolId,
        retryable: hostErr.retryable,
        crashRetries,
        message: hostErr.message,
      });
      yield* finalizeClosed({
        failPendingReason: hostErr.message,
        errorState: hostErr.message,
      });
      break;
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.logError("shared-backend.pool.dispatch-loop-crashed", {
            poolId: input.poolId,
            cause: Cause.pretty(cause),
          }).pipe(
            Effect.andThen(
              finalizeClosed({
                failPendingReason: "Shared Backend dispatch loop terminated unexpectedly.",
                errorState: Cause.pretty(cause),
              }),
            ),
          ),
    ),
  );

  const dispatchFiber = yield* Effect.forkDetach(runDispatchLoop);

  const submitTurn: SharedBackendPoolShape["submitTurn"] = Effect.fn(
    "SharedBackendPool.submitTurn",
  )(function* (submission, existingCompletion) {
    yield* Ref.update(runtimeRef, (current) => {
      const nextRoots = new Set(current.allowedRoots);
      nextRoots.add(submission.workingDirectory);
      if (submission.worktreePath) nextRoots.add(submission.worktreePath);
      if (submission.projectWorkspaceRoot) nextRoots.add(submission.projectWorkspaceRoot);
      return { ...current, allowedRoots: nextRoots };
    });
    return yield* multiplexer.submitTurn(submission, existingCompletion);
  });

  const setMaxActiveThreads: SharedBackendPoolShape["setMaxActiveThreads"] = Effect.fn(
    "SharedBackendPool.setMaxActiveThreads",
  )(function* (nextLimit) {
    const res = yield* multiplexer.setMaxActiveThreads(nextLimit);
    if (res.newlyAdmittedCount > 0) {
      yield* signalWake();
    }
  });

  const setContextRotationTokens: SharedBackendPoolShape["setContextRotationTokens"] = Effect.fn(
    "SharedBackendPool.setContextRotationTokens",
  )(function* (threshold) {
    const shouldRotate = yield* Ref.modify(runtimeRef, (current) => {
      const hit =
        !current.closed &&
        !current.rotationTriggered &&
        current.state !== "draining" &&
        current.state !== "rotating" &&
        current.contextTokens !== null &&
        current.contextTokens >=
          effectiveContextRotationTokens(threshold, current.contextLimitTokens);
      return [
        hit,
        {
          ...current,
          contextRotationTokens: threshold,
          rotationTriggered: current.rotationTriggered || hit,
        },
      ] as const;
    });
    if (shouldRotate) {
      yield* input.callbacks.onRotationThresholdReached(input.poolId);
    }
  });

  const beginDraining: SharedBackendPoolShape["beginDraining"] = Effect.fn(
    "SharedBackendPool.beginDraining",
  )(function* (mode, options) {
    const ts = yield* nowIso;
    yield* Ref.update(runtimeRef, (current) => ({
      ...current,
      state: current.closed ? current.state : mode,
      updatedAt: ts,
    }));
    const result = yield* multiplexer.beginDraining(options);
    if (result.activeCount === 0 && result.queuedCount === 0) {
      yield* finalizeClosed();
    } else {
      yield* input.callbacks.onSnapshotChanged();
    }
    return result;
  });

  const cancelThread: SharedBackendPoolShape["cancelThread"] = Effect.fn(
    "SharedBackendPool.cancelThread",
  )(function* (threadId, reason) {
    const res = yield* multiplexer.cancelThread(threadId, reason);
    if (res.cancelled && res.activeCount === 0 && res.queuedCount === 0) {
      const runtimeState = yield* Ref.get(runtimeRef);
      if (runtimeState.state === "draining" || runtimeState.state === "rotating") {
        yield* finalizeClosed();
      } else if (res.wasActive && host !== undefined) {
        // Sole remaining active turn was cancelled with no siblings left; cancel
        // the in-flight host turn promptly so it stops burning tokens.
        yield* host.cancelTurn.pipe(Effect.ignore);
      }
    }
    return { cancelled: res.cancelled, wasActive: res.wasActive };
  });

  const isAcceptingAdmissions: SharedBackendPoolShape["isAcceptingAdmissions"] = Effect.fn(
    "SharedBackendPool.isAcceptingAdmissions",
  )(function* () {
    const runtimeState = yield* Ref.get(runtimeRef);
    if (
      runtimeState.closed ||
      runtimeState.state === "draining" ||
      runtimeState.state === "rotating" ||
      runtimeState.state === "error"
    ) {
      return false;
    }
    const snap = yield* multiplexer.getSnapshot();
    return snap.acceptingAdmissions;
  });

  const isClosed: SharedBackendPoolShape["isClosed"] = () =>
    Ref.get(runtimeRef).pipe(Effect.map((state) => state.closed));

  const getSnapshot: SharedBackendPoolShape["getSnapshot"] = Effect.fn(
    "SharedBackendPool.getSnapshot",
  )(function* () {
    const [runtimeState, muxSnap] = yield* Effect.all([
      Ref.get(runtimeRef),
      multiplexer.getSnapshot(),
    ]);
    return {
      poolId: input.poolId,
      instanceId: input.poolKey.instanceId,
      trustBoundaryKey: input.poolKey.trustBoundary.key,
      modelSelection: input.poolKey.modelSelection,
      state: runtimeState.state,
      maxActiveThreads: muxSnap.maxActiveThreads,
      activeThreadIds: muxSnap.activeThreadIds,
      queuedThreadIds: muxSnap.queuedThreadIds,
      completedTurns: muxSnap.completedTurns,
      contextTokens: runtimeState.contextTokens,
      contextLimitTokens: runtimeState.contextLimitTokens,
      cacheHitRate: runtimeState.cacheHitRate,
      anchorCwd: input.poolKey.trustBoundary.anchorCwd,
      activeWorktreeCount: muxSnap.activeWorktreeCount,
      scope: input.poolKey.trustBoundary.scope,
      startedAt: runtimeState.startedAt,
      updatedAt: runtimeState.updatedAt,
      lastError: runtimeState.lastError,
      threads: muxSnap.threads,
    } satisfies SharedBackendPoolSnapshotSlice;
  });

  const close: SharedBackendPoolShape["close"] = Effect.fn("SharedBackendPool.close")(
    function* (options) {
      yield* finalizeClosed(options);
      yield* Fiber.interrupt(dispatchFiber).pipe(Effect.ignore);
    },
  );

  return {
    poolId: input.poolId,
    poolKey: input.poolKey,
    multiplexer,
    submitTurn,
    setMaxActiveThreads,
    setContextRotationTokens,
    beginDraining,
    cancelThread,
    hasThread: multiplexer.hasThread,
    getActiveTurnId: multiplexer.getActiveTurnId,
    isAcceptingAdmissions,
    isClosed,
    getSnapshot,
    awaitClosed: Deferred.await(closedDeferred),
    close,
  } satisfies SharedBackendPoolShape;
});
