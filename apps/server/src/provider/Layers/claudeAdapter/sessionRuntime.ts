/**
 * Scoped runtime state, event emission, turn completion, compaction step
 * lifecycle, and session teardown for the Claude Agent adapter.
 *
 * @module claudeAdapter/sessionRuntime
 */
import {
  forkSession as forkClaudeSession,
  startup,
  type Options as ClaudeQueryOptions,
  type SDKMessage,
  type SDKResultMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type ClaudeSettings,
  EventId,
  ProviderInstanceId,
  ProviderItemId,
  type ProviderRuntimeEvent,
  type ProviderRuntimeTurnStatus,
  RuntimeTaskId,
  type ThreadId,
  type ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";

import { ServerConfig } from "../../../config.ts";
import { spawnClaudeProcessGroup } from "../../claudeProcessGroup.ts";
import { claudeTurnUsage } from "../../claudeTurnUsage.ts";
import { resolveClaudeSdkExecutablePath } from "../../Drivers/ClaudeExecutable.ts";
import { makeClaudeEnvironment } from "../../Drivers/ClaudeHome.ts";
import {
  type ProviderAdapterError,
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionClosedError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
} from "../../Errors.ts";
import { isProcessShuttingDown, watchProcessShutdown } from "../../processShutdown.ts";
import { ProjectCheckStore } from "../../projectCheckHook.ts";
import { SollaSkillsStore } from "../../sollaSkills.ts";
import { createClaudeMcpSdkProxy } from "../ClaudeMcpSdkProxy.ts";
import { getClaudeModelCapabilities } from "../ClaudeProvider.ts";
import {
  claudeTotalProcessedTokens,
  claudeUsageInputTokens,
  claudeUsageOutputTokens,
  lastClaudeUsageIteration,
  maxClaudeContextWindowFromModelUsage,
  normalizeClaudeActiveTokenUsage,
  normalizeClaudeContextUsageApiSnapshot,
} from "../ClaudeTokenUsage.ts";
import { planStepsFromClaudeTasks } from "../ClaudeToolClassification.ts";
import { makeEventNdjsonLogger } from "../EventNdjsonLogger.ts";
import {
  asCanonicalTurnId,
  asRuntimeItemId,
  asRuntimeRequestId,
  causeMessages,
  classifyClaudeStreamFailure,
  describeUnknownSdkMessage,
  exitPlanCaptureKey,
  extractAssistantTextBlocks,
  hasDurableClaudeSessionId,
  isClaudeInterruptedCause,
  isClaudeTransportTeardownMessage,
  MAX_LOGGED_UNKNOWN_SDK_MESSAGE_KINDS,
  nativeProviderRefs,
  sdkNativeItemId,
  sdkNativeMethod,
  toMessage,
} from "./messageHelpers.ts";
import {
  type AssistantTextBlockState,
  clearAllTrackedBackgroundTasks,
  type ClaudeAdapterLiveOptions,
  type ClaudeCompactionStep,
  type ClaudeQueryRuntime,
  type ClaudeSessionContext,
  PROVIDER,
} from "./types.ts";

export const makeClaudeAdapterRuntime = Effect.fnUntraced(function* (
  claudeSettings: ClaudeSettings,
  options?: ClaudeAdapterLiveOptions,
) {
  const boundInstanceId = options?.instanceId ?? ProviderInstanceId.make("claudeAgent");
  const modelCapabilities = (model: string | null | undefined) =>
    options?.getModelCapabilities?.(model) ?? getClaudeModelCapabilities(model);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig;
  const projectCheckStore = Option.getOrUndefined(yield* Effect.serviceOption(ProjectCheckStore));
  const sollaSkillsStore = Option.getOrUndefined(yield* Effect.serviceOption(SollaSkillsStore));
  const loggedUnknownSdkMessageKinds = new Set<string>();
  const logUnknownSdkMessage = (kind: string, message: unknown) =>
    Effect.suspend(() => {
      if (loggedUnknownSdkMessageKinds.has(kind)) return Effect.void;
      if (loggedUnknownSdkMessageKinds.size >= MAX_LOGGED_UNKNOWN_SDK_MESSAGE_KINDS) {
        const oldest = loggedUnknownSdkMessageKinds.values().next().value;
        if (oldest !== undefined) loggedUnknownSdkMessageKinds.delete(oldest);
      }
      loggedUnknownSdkMessageKinds.add(kind);
      return Effect.logInfo("Claude sent a message kind the adapter does not model yet.").pipe(
        Effect.annotateLogs({ kind, preview: describeUnknownSdkMessage(kind, message) }),
      );
    });
  const crypto = yield* Crypto.Crypto;
  const claudeEnvironment = yield* makeClaudeEnvironment(claudeSettings, options?.environment).pipe(
    Effect.provideService(Path.Path, path),
  );
  const claudeSdkExecutablePath = yield* resolveClaudeSdkExecutablePath(
    claudeSettings.binaryPath,
    claudeEnvironment,
  );
  const nativeEventLogger =
    options?.nativeEventLogger ??
    (options?.nativeEventLogPath !== undefined
      ? yield* makeEventNdjsonLogger(options.nativeEventLogPath, {
          stream: "native",
        })
      : undefined);
  const managedNativeEventLogger =
    options?.nativeEventLogger === undefined ? nativeEventLogger : undefined;

  // Windows has no process groups, so there the SDK spawns the CLI itself.
  const groupClaudeProcesses = (yield* HostProcessPlatform) !== "win32";
  const createQuery =
    options?.createQuery ??
    (async (input: {
      readonly prompt: AsyncIterable<SDKUserMessage>;
      readonly options: ClaudeQueryOptions;
    }) => {
      // `query()` begins consuming streaming input as soon as the subprocess
      // is spawned. That lets the first model request race the CLI's MCP
      // registry: the API can receive an MCP schema while the local executor
      // still answers the resulting tool call with "No such tool available".
      // Warm startup completes the initialize handshake (including always-load
      // MCP servers) before releasing the first prompt to Claude.
      const warmQuery = await startup({
        options:
          !groupClaudeProcesses || input.options.spawnClaudeCodeProcess !== undefined
            ? input.options
            : { ...input.options, spawnClaudeCodeProcess: spawnClaudeProcessGroup },
      });
      return warmQuery.query(input.prompt) as ClaudeQueryRuntime;
    });
  const createMcpProxy = options?.createMcpProxy ?? createClaudeMcpSdkProxy;
  const materializeFork = options?.forkSession ?? forkClaudeSession;

  const sessions = new Map<ThreadId, ClaudeSessionContext>();
  /**
   * Models on which an Auto effort change was seen to discard the cached
   * conversation after all. Once a model is here, a level is only lowered when
   * there is no warm cache to lose. Kept for the life of the process.
   */
  const effortChangeRestartsCache = new Set<string>();
  let stoppingAll = false;
  const isStoppingAll = () => stoppingAll;
  const setStoppingAll = (value: boolean) => {
    stoppingAll = value;
  };
  // Held for the adapter's lifetime and released with it, so repeated builds
  // in a test run cannot accumulate signal listeners.
  const unwatchShutdown = watchProcessShutdown();
  yield* Effect.addFinalizer(() => Effect.sync(unwatchShutdown));
  const runtimeEventQueue = yield* Queue.unbounded<ProviderRuntimeEvent>();

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const randomUUIDv4 = crypto.randomUUIDv4.pipe(
    Effect.mapError(
      (cause) =>
        new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "crypto/randomUUIDv4",
          detail: "Failed to generate Claude runtime identifier.",
          cause,
        }),
    ),
  );
  const nextEventId = Effect.map(randomUUIDv4, (id) => EventId.make(id));
  const makeEventStamp = () => Effect.all({ eventId: nextEventId, createdAt: nowIso });

  const offerRuntimeEvent = (event: ProviderRuntimeEvent): Effect.Effect<void> =>
    Queue.offer(runtimeEventQueue, event).pipe(Effect.asVoid);

  const logNativeSdkMessage = Effect.fnUntraced(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (!nativeEventLogger) {
      return;
    }

    const observedAt = yield* nowIso;
    const itemId = sdkNativeItemId(message);

    yield* nativeEventLogger.write(
      {
        observedAt,
        event: {
          id:
            "uuid" in message && typeof message.uuid === "string"
              ? message.uuid
              : yield* randomUUIDv4,
          kind: "notification",
          provider: PROVIDER,
          createdAt: observedAt,
          method: sdkNativeMethod(message),
          ...(typeof message.session_id === "string"
            ? { providerThreadId: message.session_id }
            : {}),
          ...(context.turnState
            ? {
                turnId: asCanonicalTurnId(context.turnState.turnId),
              }
            : {}),
          ...(itemId ? { itemId: ProviderItemId.make(itemId) } : {}),
          payload: message,
        },
      },
      context.session.threadId,
    );
  });

  const snapshotThread = Effect.fn("snapshotThread")(function* (context: ClaudeSessionContext) {
    const threadId = context.session.threadId;
    if (!threadId) {
      return yield* new ProviderAdapterValidationError({
        provider: PROVIDER,
        operation: "readThread",
        issue: "Session thread id is not initialized yet.",
      });
    }
    return {
      threadId,
      turns: context.turns.map((turn) => ({
        id: turn.id,
        items: [...turn.items],
      })),
    };
  });

  const updateResumeCursor = Effect.fn("updateResumeCursor")(function* (
    context: ClaudeSessionContext,
  ) {
    const threadId = context.session.threadId;
    if (!threadId) return;

    const resumeCursor = {
      threadId,
      ...(context.resumeSessionId ? { resume: context.resumeSessionId } : {}),
      ...(context.lastAssistantUuid ? { resumeSessionAt: context.lastAssistantUuid } : {}),
      turnCount: context.turns.length,
      ...(context.autoEffort ? { effort: context.autoEffort.workLevel } : {}),
    };

    context.session = {
      ...context.session,
      resumeCursor,
      updatedAt: yield* nowIso,
    };
  });

  const ensureAssistantTextBlock = Effect.fn("ensureAssistantTextBlock")(function* (
    context: ClaudeSessionContext,
    blockIndex: number,
    blockOptions?: {
      readonly fallbackText?: string;
      readonly streamClosed?: boolean;
    },
  ) {
    const turnState = context.turnState;
    if (!turnState) {
      return undefined;
    }

    const existing = turnState.assistantTextBlocks.get(blockIndex);
    if (existing && !existing.completionEmitted) {
      if (existing.fallbackText.length === 0 && blockOptions?.fallbackText) {
        existing.fallbackText = blockOptions.fallbackText;
      }
      if (blockOptions?.streamClosed) {
        existing.streamClosed = true;
      }
      return { blockIndex, block: existing };
    }

    const block: AssistantTextBlockState = {
      itemId: yield* randomUUIDv4,
      blockIndex,
      emittedTextDelta: false,
      fallbackText: blockOptions?.fallbackText ?? "",
      streamClosed: blockOptions?.streamClosed ?? false,
      completionEmitted: false,
    };
    turnState.assistantTextBlocks.set(blockIndex, block);
    turnState.assistantTextBlockOrder.push(block);
    return { blockIndex, block };
  });

  const createSyntheticAssistantTextBlock = Effect.fn("createSyntheticAssistantTextBlock")(
    function* (context: ClaudeSessionContext, fallbackText: string) {
      const turnState = context.turnState;
      if (!turnState) {
        return undefined;
      }

      const blockIndex = turnState.nextSyntheticAssistantBlockIndex;
      turnState.nextSyntheticAssistantBlockIndex -= 1;
      return yield* ensureAssistantTextBlock(context, blockIndex, {
        fallbackText,
        streamClosed: true,
      });
    },
  );

  const completeAssistantTextBlock = Effect.fn("completeAssistantTextBlock")(function* (
    context: ClaudeSessionContext,
    block: AssistantTextBlockState,
    completeOptions?: {
      readonly force?: boolean;
      readonly rawMethod?: string;
      readonly rawPayload?: unknown;
    },
  ) {
    const turnState = context.turnState;
    if (!turnState || block.completionEmitted) {
      return;
    }

    if (!completeOptions?.force && !block.streamClosed) {
      return;
    }

    if (!block.emittedTextDelta && block.fallbackText.length > 0) {
      const deltaStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "content.delta",
        eventId: deltaStamp.eventId,
        provider: PROVIDER,
        createdAt: deltaStamp.createdAt,
        threadId: context.session.threadId,
        turnId: turnState.turnId,
        itemId: asRuntimeItemId(block.itemId),
        payload: {
          streamKind: "assistant_text",
          delta: block.fallbackText,
        },
        providerRefs: nativeProviderRefs(context),
        ...(completeOptions?.rawMethod || completeOptions?.rawPayload
          ? {
              raw: {
                source: "claude.sdk.message" as const,
                ...(completeOptions.rawMethod ? { method: completeOptions.rawMethod } : {}),
                payload: completeOptions?.rawPayload,
              },
            }
          : {}),
      });
    }

    block.completionEmitted = true;
    if (turnState.assistantTextBlocks.get(block.blockIndex) === block) {
      turnState.assistantTextBlocks.delete(block.blockIndex);
    }

    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "item.completed",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      itemId: asRuntimeItemId(block.itemId),
      threadId: context.session.threadId,
      turnId: turnState.turnId,
      payload: {
        itemType: "assistant_message",
        status: "completed",
        title: "Assistant message",
        ...(block.fallbackText.length > 0 ? { detail: block.fallbackText } : {}),
      },
      providerRefs: nativeProviderRefs(context),
      ...(completeOptions?.rawMethod || completeOptions?.rawPayload
        ? {
            raw: {
              source: "claude.sdk.message" as const,
              ...(completeOptions.rawMethod ? { method: completeOptions.rawMethod } : {}),
              payload: completeOptions?.rawPayload,
            },
          }
        : {}),
    });
  });

  const backfillAssistantTextBlocksFromSnapshot = Effect.fn(
    "backfillAssistantTextBlocksFromSnapshot",
  )(function* (context: ClaudeSessionContext, message: SDKMessage) {
    const turnState = context.turnState;
    if (!turnState) {
      return;
    }

    const snapshotTextBlocks = extractAssistantTextBlocks(message);
    if (snapshotTextBlocks.length === 0) {
      return;
    }

    const orderedBlocks = turnState.assistantTextBlockOrder.map((block) => ({
      blockIndex: block.blockIndex,
      block,
    }));

    for (const [position, text] of snapshotTextBlocks.entries()) {
      const existingEntry = orderedBlocks[position];
      const entry =
        existingEntry ??
        (yield* createSyntheticAssistantTextBlock(context, text).pipe(
          Effect.map((created) => {
            if (!created) {
              return undefined;
            }
            orderedBlocks.push(created);
            return created;
          }),
        ));
      if (!entry) {
        continue;
      }

      if (entry.block.fallbackText.length === 0) {
        entry.block.fallbackText = text;
      }

      if (entry.block.streamClosed && !entry.block.completionEmitted) {
        yield* completeAssistantTextBlock(context, entry.block, {
          rawMethod: "claude/assistant",
          rawPayload: message,
        });
      }
    }
  });

  const ensureThreadId = Effect.fn("ensureThreadId")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (typeof message.session_id !== "string" || message.session_id.length === 0) {
      return;
    }
    if (!hasDurableClaudeSessionId(message)) {
      return;
    }
    const nextThreadId = message.session_id;
    context.resumeSessionId = message.session_id;
    yield* updateResumeCursor(context);

    if (context.lastThreadStartedId !== nextThreadId) {
      context.lastThreadStartedId = nextThreadId;
      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "thread.started",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        payload: {
          providerThreadId: nextThreadId,
        },
        providerRefs: {},
        raw: {
          source: "claude.sdk.message",
          method: "claude/thread/started",
          payload: {
            session_id: message.session_id,
          },
        },
      });
    }
  });

  const emitRuntimeError = Effect.fn("emitRuntimeError")(function* (
    context: ClaudeSessionContext,
    message: string,
    cause?: unknown,
    failureKind?: "retryable-upstream",
  ) {
    if (cause !== undefined) {
      void cause;
    }
    const turnState = context.turnState;
    const stamp = yield* makeEventStamp();
    if (!context.stopped && failureKind !== "retryable-upstream") {
      context.session = {
        ...context.session,
        status: "error",
        lastError: message,
        updatedAt: stamp.createdAt,
      };
    }
    yield* offerRuntimeEvent({
      type: "runtime.error",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(turnState ? { turnId: asCanonicalTurnId(turnState.turnId) } : {}),
      payload: {
        message,
        class: "provider_error",
        ...(cause !== undefined ? { detail: cause } : {}),
        ...(failureKind !== undefined ? { failureKind } : {}),
      },
      providerRefs: nativeProviderRefs(context),
    });
  });

  const emitRuntimeWarning = Effect.fn("emitRuntimeWarning")(function* (
    context: ClaudeSessionContext,
    message: string,
    detail?: unknown,
  ) {
    const turnState = context.turnState;
    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "runtime.warning",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(turnState ? { turnId: asCanonicalTurnId(turnState.turnId) } : {}),
      payload: {
        message,
        ...(detail !== undefined ? { detail } : {}),
      },
      providerRefs: nativeProviderRefs(context),
    });
  });

  const emitThreadTokenUsage = Effect.fn("emitThreadTokenUsage")(function* (
    context: ClaudeSessionContext,
    usage: ThreadTokenUsageSnapshot | undefined,
    usageOptions?: {
      readonly rawMethod?: string;
      readonly rawPayload?: unknown;
    },
  ) {
    if (!usage) {
      return;
    }

    context.lastKnownTokenUsage = usage;
    context.lastKnownTotalProcessedTokens =
      usage.totalProcessedTokens ?? context.lastKnownTotalProcessedTokens;

    const turnState = context.turnState;
    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "thread.token-usage.updated",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(turnState ? { turnId: turnState.turnId } : {}),
      payload: {
        // The cache's expiry rides with every reading, so whoever reads the
        // newest one can tell when re-reading this history stops being cheap.
        usage:
          context.promptCacheTtlMs !== undefined && context.lastRequestAtMs !== undefined
            ? {
                ...usage,
                promptCacheExpiresAt: DateTime.formatIso(
                  DateTime.makeUnsafe(context.lastRequestAtMs + context.promptCacheTtlMs),
                ),
              }
            : usage,
      },
      providerRefs: nativeProviderRefs(context),
      ...(usageOptions?.rawMethod || usageOptions?.rawPayload
        ? {
            raw: {
              source: "claude.sdk.message" as const,
              ...(usageOptions.rawMethod ? { method: usageOptions.rawMethod } : {}),
              payload: usageOptions.rawPayload,
            },
          }
        : {}),
    });
  });

  const queryCurrentContextUsage = Effect.fn("queryCurrentContextUsage")(function* (
    context: ClaudeSessionContext,
    totalProcessedTokens?: number,
  ) {
    if (!context.query.getContextUsage) {
      return undefined;
    }

    const usage = yield* Effect.promise(async () => {
      try {
        return await context.query.getContextUsage?.();
      } catch {
        return undefined;
      }
    });
    if (!usage) {
      return undefined;
    }

    context.lastKnownContextWindow = usage.rawMaxTokens;
    context.autoCompactionBaseWindow ??= usage.maxTokens;
    return normalizeClaudeContextUsageApiSnapshot(
      usage,
      totalProcessedTokens,
      context.autoCompactionBaseWindow,
    );
  });

  const emitProposedPlanCompleted = Effect.fn("emitProposedPlanCompleted")(function* (
    context: ClaudeSessionContext,
    input: {
      readonly planMarkdown: string;
      readonly toolUseId?: string | undefined;
      readonly rawSource: "claude.sdk.message" | "claude.sdk.permission";
      readonly rawMethod: string;
      readonly rawPayload: unknown;
    },
  ) {
    const turnState = context.turnState;
    const planMarkdown = input.planMarkdown.trim();
    if (!turnState || planMarkdown.length === 0) {
      return;
    }

    const captureKey = exitPlanCaptureKey({
      toolUseId: input.toolUseId,
      planMarkdown,
    });
    if (turnState.capturedProposedPlanKeys.has(captureKey)) {
      return;
    }
    turnState.capturedProposedPlanKeys.add(captureKey);

    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "turn.proposed.completed",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      turnId: turnState.turnId,
      payload: {
        planMarkdown,
      },
      providerRefs: nativeProviderRefs(context, {
        providerItemId: input.toolUseId,
      }),
      raw: {
        source: input.rawSource,
        method: input.rawMethod,
        payload: input.rawPayload,
      },
    });
  });

  const emitClaudeTaskPlanUpdated = Effect.fn("emitClaudeTaskPlanUpdated")(function* (
    context: ClaudeSessionContext,
    input: {
      readonly toolUseId: string;
      readonly rawMethod: string;
      readonly rawPayload: unknown;
    },
  ) {
    const plan = planStepsFromClaudeTasks(context.claudeTasks);
    if (plan.length === 0) {
      return;
    }

    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "turn.plan.updated",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
      payload: {
        explanation: "Claude Tasks",
        plan,
      },
      providerRefs: nativeProviderRefs(context, {
        providerItemId: input.toolUseId,
      }),
      raw: {
        source: "claude.sdk.message",
        method: input.rawMethod,
        payload: input.rawPayload,
      },
    });
  });

  const completeTurn = Effect.fn("completeTurn")(function* (
    context: ClaudeSessionContext,
    status: ProviderRuntimeTurnStatus,
    errorMessage?: string,
    result?: SDKResultMessage,
    failureKind?: "retryable-upstream",
  ) {
    const resultContextWindow = maxClaudeContextWindowFromModelUsage(result?.modelUsage);
    if (resultContextWindow !== undefined) {
      context.lastKnownContextWindow = resultContextWindow;
    }

    const maxTokens =
      context.autoCompactionBaseWindow ?? resultContextWindow ?? context.lastKnownContextWindow;
    const accumulatedTotalProcessedTokens = claudeTotalProcessedTokens(result?.usage);
    if (accumulatedTotalProcessedTokens !== undefined) {
      context.lastKnownTotalProcessedTokens = accumulatedTotalProcessedTokens;
    }
    const turnUsage = claudeTurnUsage({
      ledger: context.usageLedger,
      result,
      model: context.currentApiModelId,
    });
    context.usageLedger = turnUsage.ledger;

    const contextUsageSnapshot = yield* queryCurrentContextUsage(
      context,
      accumulatedTotalProcessedTokens ?? context.lastKnownTotalProcessedTokens,
    );
    const resultUsageRecord =
      result?.usage && typeof result.usage === "object" && !Array.isArray(result.usage)
        ? (result.usage as Record<string, unknown>)
        : undefined;
    const hasResultUsageIteration =
      resultUsageRecord !== undefined && lastClaudeUsageIteration(resultUsageRecord) !== undefined;
    const resultHasActiveUsage =
      resultUsageRecord !== undefined &&
      (hasResultUsageIteration ||
        claudeUsageInputTokens(resultUsageRecord) + claudeUsageOutputTokens(resultUsageRecord) > 0);
    const resultTotalOnly =
      resultUsageRecord !== undefined &&
      !resultHasActiveUsage &&
      claudeTotalProcessedTokens(resultUsageRecord) !== undefined;
    const resultIterationSnapshot = resultUsageRecord
      ? normalizeClaudeActiveTokenUsage(
          resultUsageRecord,
          maxTokens,
          accumulatedTotalProcessedTokens ?? context.lastKnownTotalProcessedTokens,
        )
      : undefined;
    const lastGoodUsage = context.lastKnownTokenUsage;
    const usageSnapshot: ThreadTokenUsageSnapshot | undefined =
      contextUsageSnapshot ??
      (resultTotalOnly && lastGoodUsage
        ? {
            ...lastGoodUsage,
            ...(typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0
              ? { maxTokens }
              : {}),
            ...(typeof accumulatedTotalProcessedTokens === "number" &&
            Number.isFinite(accumulatedTotalProcessedTokens) &&
            accumulatedTotalProcessedTokens > lastGoodUsage.usedTokens
              ? {
                  totalProcessedTokens: accumulatedTotalProcessedTokens,
                }
              : {}),
          }
        : resultIterationSnapshot) ??
      (lastGoodUsage
        ? {
            ...lastGoodUsage,
            ...(typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0
              ? { maxTokens }
              : {}),
            ...(typeof accumulatedTotalProcessedTokens === "number" &&
            Number.isFinite(accumulatedTotalProcessedTokens) &&
            accumulatedTotalProcessedTokens > lastGoodUsage.usedTokens
              ? {
                  totalProcessedTokens: accumulatedTotalProcessedTokens,
                }
              : {}),
          }
        : undefined);

    const turnState = context.turnState;
    if (!turnState) {
      yield* emitThreadTokenUsage(context, usageSnapshot, {
        rawMethod: "claude/result",
        rawPayload: result ?? { status },
      });

      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "turn.completed",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        payload: {
          state: status,
          ...(result?.stop_reason !== undefined ? { stopReason: result.stop_reason } : {}),
          ...(result?.usage ? { usage: result.usage } : {}),
          ...(result?.modelUsage ? { modelUsage: result.modelUsage } : {}),
          ...(typeof result?.total_cost_usd === "number"
            ? { totalCostUsd: result.total_cost_usd }
            : {}),
          ...(turnUsage.usage ? { turnUsage: turnUsage.usage } : {}),
          ...(errorMessage ? { errorMessage } : {}),
          ...(failureKind !== undefined ? { failureKind } : {}),
        },
        providerRefs: {},
      });
      return;
    }

    for (const [index, tool] of context.inFlightTools.entries()) {
      const toolStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "item.completed",
        eventId: toolStamp.eventId,
        provider: PROVIDER,
        createdAt: toolStamp.createdAt,
        threadId: context.session.threadId,
        turnId: turnState.turnId,
        itemId: asRuntimeItemId(tool.itemId),
        payload: {
          itemType: tool.itemType,
          status: status === "completed" ? "completed" : "failed",
          title: tool.title,
          ...(tool.detail ? { detail: tool.detail } : {}),
          data: {
            toolName: tool.toolName,
            input: tool.input,
          },
        },
        providerRefs: nativeProviderRefs(context, {
          providerItemId: tool.itemId,
        }),
        raw: {
          source: "claude.sdk.message",
          method: "claude/result",
          payload: result ?? { status },
        },
      });
      context.inFlightTools.delete(index);
    }
    // Clear any remaining stale entries (e.g. from interrupted content blocks)
    context.inFlightTools.clear();

    for (const block of turnState.assistantTextBlockOrder) {
      yield* completeAssistantTextBlock(context, block, {
        force: true,
        rawMethod: "claude/result",
        rawPayload: result ?? { status },
      });
    }

    context.turns.push({
      id: turnState.turnId,
      items: [...turnState.items],
    });

    yield* emitThreadTokenUsage(context, usageSnapshot, {
      rawMethod: "claude/result",
      rawPayload: result ?? { status },
    });

    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "turn.completed",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      turnId: turnState.turnId,
      payload: {
        state: status,
        ...(result?.stop_reason !== undefined ? { stopReason: result.stop_reason } : {}),
        ...(result?.usage ? { usage: result.usage } : {}),
        ...(result?.modelUsage ? { modelUsage: result.modelUsage } : {}),
        ...(typeof result?.total_cost_usd === "number"
          ? { totalCostUsd: result.total_cost_usd }
          : {}),
        ...(turnUsage.usage ? { turnUsage: turnUsage.usage } : {}),
        ...(errorMessage ? { errorMessage } : {}),
        ...(failureKind !== undefined ? { failureKind } : {}),
      },
      providerRefs: nativeProviderRefs(context),
    });

    const updatedAt = yield* nowIso;
    context.turnState = undefined;
    const { lastError: previousLastError, ...sessionWithoutLastError } = context.session;
    const isTerminalTurnFailure = status === "failed" && failureKind !== "retryable-upstream";
    const nextLastError = isTerminalTurnFailure ? (errorMessage ?? previousLastError) : undefined;
    context.session = {
      ...sessionWithoutLastError,
      status: isTerminalTurnFailure ? "error" : "ready",
      activeTurnId: undefined,
      updatedAt,
      ...(nextLastError ? { lastError: nextLastError } : {}),
    };
    yield* updateResumeCursor(context);
  });

  /** Fails every message waiting on a compaction that will not hand them on. */
  const rejectCompactionStepMessages = Effect.fn("rejectCompactionStepMessages")(function* (
    context: ClaudeSessionContext,
    step: ClaudeCompactionStep,
    error: ProviderAdapterRequestError,
  ) {
    const acceptances = [step.firstAcceptance, ...step.held.map((item) => item.acceptance)].filter(
      (acceptance) => acceptance !== undefined,
    );
    for (const acceptance of acceptances) {
      context.pendingPromptAcceptances.delete(acceptance);
      yield* Deferred.fail(acceptance, error);
    }
  });

  /**
   * Ends a compaction the adapter started. Inside a turn the turn goes on:
   * the message it was started for is built and handed to the SDK now, and
   * anything sent meanwhile follows it. A turn the person stopped ends here
   * instead, with its message undelivered.
   */
  const finishCompactionStep = Effect.fn("finishCompactionStep")(function* (
    context: ClaudeSessionContext,
    step: ClaudeCompactionStep,
    result: SDKResultMessage,
  ) {
    context.compactionStep = undefined;
    yield* Deferred.succeed(step.done, step.compacted);
    yield* Effect.logInfo("claude.idle-compaction.finished", {
      threadId: context.session.threadId,
      reason: step.reason,
      compacted: step.compacted,
      cancelled: step.cancelled,
    });
    if (step.turnId === undefined || step.first === undefined) return;

    const turnIsCurrent = context.turnState?.turnId === step.turnId;
    if (context.stopped || step.cancelled || !turnIsCurrent) {
      yield* rejectCompactionStepMessages(
        context,
        step,
        new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "session/prompt",
          detail: `Claude turn for thread '${context.session.threadId}' ended while its history was being compacted, before the message reached the SDK.`,
        }),
      );
      if (turnIsCurrent) yield* completeTurn(context, "interrupted", undefined, result);
      return;
    }

    const contextRecovery = context.pendingContextRecovery;
    context.pendingContextRecovery = undefined;
    const first = yield* Effect.exit(step.first(contextRecovery));
    if (Exit.isFailure(first)) {
      const detail = toMessage(Cause.squash(first.cause), "Failed to prepare the message.");
      yield* rejectCompactionStepMessages(
        context,
        step,
        new ProviderAdapterRequestError({ provider: PROVIDER, method: "session/prompt", detail }),
      );
      yield* emitRuntimeError(context, detail);
      yield* completeTurn(context, "failed", detail, result);
      return;
    }
    for (const item of [first.value, ...step.held]) {
      const queued = yield* Queue.offer(context.promptQueue, item);
      if (!queued && item.acceptance !== undefined) {
        context.pendingPromptAcceptances.delete(item.acceptance);
        yield* Deferred.fail(
          item.acceptance,
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "session/prompt",
            detail: `Claude session for thread '${context.session.threadId}' stopped before queued input reached the SDK.`,
          }),
        );
      }
    }
  });

  /**
   * Looks at one SDK message while a compaction the adapter started is
   * running. True when the message belonged to the compaction and is done
   * with; false to let the ordinary handling see it.
   */
  const handleCompactionStepMessage = Effect.fn("handleCompactionStepMessage")(function* (
    context: ClaudeSessionContext,
    step: ClaudeCompactionStep,
    message: SDKMessage,
  ) {
    if (message.type === "system" && message.subtype === "status") {
      if ("compact_result" in message || "compact_error" in message) step.ended = true;
      // Between turns there is no work indicator for the status to drive.
      return step.turnId === undefined;
    }
    if (message.type === "system" && message.subtype === "compact_boundary") {
      step.compacted = true;
      return false;
    }
    if (
      message.type === "assistant" &&
      message.parent_tool_use_id == null &&
      (message.message as { readonly model?: unknown }).model === "<synthetic>"
    ) {
      // The CLI's own note that the command did not compact ("Compaction
      // canceled.", "Error: No messages to compact"). Not a reply to anyone.
      step.ended = true;
      yield* Effect.logInfo("claude.idle-compaction.note", {
        threadId: context.session.threadId,
        note: message.message.content.flatMap((block) =>
          block.type === "text" ? [block.text] : [],
        ),
      });
      return true;
    }
    if (message.type !== "result") return false;
    if (!step.ended && message.num_turns !== 0) {
      // Other work's result, landing while the command is still queued. Inside
      // a turn it must not end the turn the compaction belongs to.
      return step.turnId !== undefined;
    }
    yield* finishCompactionStep(context, step, message);
    return true;
  });

  const stopSessionInternal = Effect.fn("stopSessionInternal")(function* (
    context: ClaudeSessionContext,
    stopOptions?: { readonly emitExitEvent?: boolean },
  ) {
    if (context.stopped) return;

    context.stopped = true;

    for (const [requestId, pending] of context.pendingApprovals) {
      yield* Deferred.succeed(pending.decision, "cancel");
      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "request.resolved",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
        requestId: asRuntimeRequestId(requestId),
        payload: {
          requestType: pending.requestType,
          decision: "cancel",
        },
        providerRefs: nativeProviderRefs(context),
      });
    }
    context.pendingApprovals.clear();

    // Same reason as the approvals above: a request nobody can answer any more
    // must not stay open, or the thread can never be settled.
    for (const pending of Array.from(context.pendingUserInputs.values())) {
      yield* pending.cancel;
    }

    if (context.turnState) {
      yield* completeTurn(context, "interrupted", "Session stopped.");
    }
    // A compaction the session was running will never report back now.
    if (context.compactionStep !== undefined) {
      yield* Deferred.succeed(context.compactionStep.done, false);
      context.compactionStep = undefined;
    }

    const stoppedPromptError = new ProviderAdapterRequestError({
      provider: PROVIDER,
      method: "session/prompt",
      detail: `Claude session for thread '${context.session.threadId}' stopped before queued input reached the SDK.`,
    });
    // Shut the queue before failing what is waiting on it: a send that slips
    // in between would otherwise enqueue onto a queue nobody reads, with an
    // acceptance this loop has already passed.
    yield* Queue.shutdown(context.promptQueue);
    yield* Effect.forEach(
      context.pendingPromptAcceptances,
      (acceptance) => Deferred.fail(acceptance, stoppedPromptError),
      { discard: true },
    );
    context.pendingPromptAcceptances.clear();

    const streamFiber = context.streamFiber;
    context.streamFiber = undefined;
    // Closing the SDK releases its pending iterator read. Joining the stream
    // first waits for iterator.return(), which itself waits for that read and
    // can deadlock an idle session's Stop or provider handoff.
    yield* Effect.try({
      try: () => context.query.close(),
      catch: (cause) =>
        new ProviderAdapterProcessError({
          provider: PROVIDER,
          threadId: context.session.threadId,
          detail: "Failed to close Claude runtime query.",
          cause,
        }),
    }).pipe(
      Effect.catch((error) =>
        emitRuntimeError(context, "Failed to close Claude runtime query.", {
          errorTag: error._tag,
          provider: error.provider,
          threadId: error.threadId,
          detail: error.detail,
        }),
      ),
    );

    if (streamFiber && streamFiber.pollUnsafe() === undefined) {
      yield* Fiber.interrupt(streamFiber);
    }

    const mcpProxy = context.mcpProxy;
    if (mcpProxy) {
      yield* Effect.tryPromise({
        try: () => mcpProxy.close(),
        catch: (cause) =>
          new ProviderAdapterProcessError({
            provider: PROVIDER,
            threadId: context.session.threadId,
            detail: "Failed to close the Claude MCP bridge.",
            cause,
          }),
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("claude.mcp-bridge.close-failed", {
            threadId: context.session.threadId,
            cause,
          }),
        ),
      );
    }

    const updatedAt = yield* nowIso;
    for (const taskId of context.activeBackgroundTaskIds) {
      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "task.completed",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        payload: {
          taskId: RuntimeTaskId.make(taskId),
          status: "stopped",
          summary: "Provider session ended before this task finished.",
        },
        providerRefs: nativeProviderRefs(context),
      });
    }
    clearAllTrackedBackgroundTasks(context);
    context.session = {
      ...context.session,
      status: "closed",
      activeTurnId: undefined,
      updatedAt,
    };

    if (stopOptions?.emitExitEvent !== false) {
      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "session.exited",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        payload: {
          reason: "Session stopped",
          exitKind: "graceful",
        },
        providerRefs: {},
      });
    }

    const tokenOptimizerProxy = context.tokenOptimizerProxy;
    if (tokenOptimizerProxy) {
      yield* Effect.tryPromise({
        try: () => tokenOptimizerProxy.close(),
        catch: (cause) =>
          new ProviderAdapterProcessError({
            provider: PROVIDER,
            threadId: context.session.threadId,
            detail: "Failed to close the Token Optimizer proxy.",
            cause,
          }),
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("claude.token-optimizer.close-failed", {
            threadId: context.session.threadId,
            cause,
          }),
        ),
      );
    }

    sessions.delete(context.session.threadId);
  });

  const handleStreamExit = Effect.fn("handleStreamExit")(function* (
    context: ClaudeSessionContext,
    exit: Exit.Exit<void, ProviderAdapterProcessError>,
  ) {
    // The latch, not just the adapter's own flag: `stoppingAll` is set by the
    // teardown path, and on a quit the stream breaks before that path runs. A
    // turn interrupted by the app closing is not the agent failing — this is
    // the whole of the red "Runtime error" that appeared on every app update.
    if (stoppingAll || context.stopped || isProcessShuttingDown()) {
      return;
    }

    if (Exit.isFailure(exit)) {
      if (isClaudeInterruptedCause(exit.cause)) {
        if (context.turnState) {
          // Distinguish the two so a restart does not read as the user having
          // hit stop, and neither reads as the agent failing.
          const tornDown = causeMessages(exit.cause).some(isClaudeTransportTeardownMessage);
          yield* completeTurn(
            context,
            "interrupted",
            tornDown
              ? "Claude runtime stopped because the session was restarted."
              : "Claude runtime interrupted.",
          );
        }
      } else {
        const failures = exit.cause.reasons.flatMap((reason) =>
          Cause.isFailReason(reason) ? [reason.error] : [],
        );
        const message = failures[0]?.detail ?? "Claude runtime stream failed.";
        // Every failure used to arrive as those same four words, with nothing
        // in the event to tell a spent credential from a dropped network from
        // a killed process — the log said `failureCount: 1` and no more.
        //
        // The cause itself deliberately stays out (see "keeps Claude stream
        // failure events structural": it can carry credential material, and
        // this payload is stored and projected to clients). A classification is
        // the part that is safe to keep — it is derived from the cause but
        // reproduces none of it.
        yield* emitRuntimeError(context, message, {
          failureCount: failures.length,
          failureTags: failures.map((failure) => failure._tag),
          failureReason: classifyClaudeStreamFailure(causeMessages(exit.cause)),
        });
        yield* completeTurn(context, "failed", message);
      }
    } else if (context.turnState) {
      // The iterable returned rather than threw, so nothing raised an error —
      // yet a turn was still live, which means the runtime went away mid-turn
      // (process exit, dropped connection, killed pipe).
      //
      // This must settle as "failed", not "interrupted". Ingestion maps every
      // non-failed completion to session status "ready", and the projection
      // then settles the turn as "completed" — so an abandoned turn used to
      // record itself as a successful one, with no error event anywhere. That
      // is indistinguishable from the model simply finishing, which is exactly
      // how a dropped connection came to look like a finished turn.
      const message = "Claude runtime stream ended before the turn finished.";
      yield* emitRuntimeError(context, message);
      yield* completeTurn(context, "failed", message);
    }

    yield* stopSessionInternal(context, {
      emitExitEvent: true,
    });
  });

  const requireSession = (
    threadId: ThreadId,
  ): Effect.Effect<ClaudeSessionContext, ProviderAdapterError> => {
    const context = sessions.get(threadId);
    if (!context) {
      return Effect.fail(
        new ProviderAdapterSessionNotFoundError({
          provider: PROVIDER,
          threadId,
        }),
      );
    }
    if (context.stopped || context.session.status === "closed") {
      return Effect.fail(
        new ProviderAdapterSessionClosedError({
          provider: PROVIDER,
          threadId,
        }),
      );
    }
    return Effect.succeed(context);
  };

  return {
    claudeSettings,
    options,
    boundInstanceId,
    modelCapabilities,
    fileSystem,
    serverConfig,
    projectCheckStore,
    sollaSkillsStore,
    claudeEnvironment,
    claudeSdkExecutablePath,
    managedNativeEventLogger,
    createQuery,
    createMcpProxy,
    materializeFork,
    sessions,
    effortChangeRestartsCache,
    isStoppingAll,
    setStoppingAll,
    runtimeEventQueue,
    nowIso,
    randomUUIDv4,
    makeEventStamp,
    offerRuntimeEvent,
    logUnknownSdkMessage,
    logNativeSdkMessage,
    snapshotThread,
    updateResumeCursor,
    ensureAssistantTextBlock,
    completeAssistantTextBlock,
    backfillAssistantTextBlocksFromSnapshot,
    ensureThreadId,
    emitRuntimeError,
    emitRuntimeWarning,
    emitThreadTokenUsage,
    emitProposedPlanCompleted,
    emitClaudeTaskPlanUpdated,
    completeTurn,
    handleCompactionStepMessage,
    handleStreamExit,
    stopSessionInternal,
    requireSession,
  };
});

export type ClaudeAdapterRuntime = Effect.Success<ReturnType<typeof makeClaudeAdapterRuntime>>;
