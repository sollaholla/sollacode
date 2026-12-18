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
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type ClaudeSettings,
  EventId,
  ProviderInstanceId,
  ProviderItemId,
  type ProviderRuntimeEvent,
  type ThreadId,
} from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";

import { ServerSettingsService } from "../../../serverSettings.ts";
import { makeClaudeTransport } from "../ClaudeTokenOptimizerProxy.ts";
import { ServerConfig } from "../../../config.ts";
import { ownsProcessSession } from "../../../vibe/processHost.ts";
import { spawnClaudeProcessGroup } from "../../claudeProcessGroup.ts";
import { resolveClaudeSdkExecutablePath } from "../../Drivers/ClaudeExecutable.ts";
import { makeClaudeEnvironment } from "../../Drivers/ClaudeHome.ts";
import {
  type ProviderAdapterError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionClosedError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
} from "../../Errors.ts";
import { watchProcessShutdown } from "../../processShutdown.ts";
import { ProjectCheckStore } from "../../projectCheckHook.ts";
import { SollaSkillsStore } from "../../sollaSkills.ts";
import { createClaudeMcpSdkProxy } from "../ClaudeMcpSdkProxy.ts";
import { getClaudeModelCapabilities } from "../ClaudeProvider.ts";
import { makeEventNdjsonLogger } from "../EventNdjsonLogger.ts";
import {
  asCanonicalTurnId,
  describeUnknownSdkMessage,
  MAX_LOGGED_UNKNOWN_SDK_MESSAGE_KINDS,
  sdkNativeItemId,
  sdkNativeMethod,
} from "./messageHelpers.ts";
import { makeClaudeRuntimeEmitters } from "./sessionRuntime/runtimeEmitters.ts";
import { makeClaudeTurnLifecycle } from "./sessionRuntime/turnLifecycle.ts";
import {
  type ClaudeAdapterLiveOptions,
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
  const settings = Option.getOrUndefined(yield* Effect.serviceOption(ServerSettingsService));
  const transport = makeClaudeTransport();
  const sessionTransport = settings
    ? settings.getSettings.pipe(
        Effect.map((value) => (value.chatMode === "shared-backend" ? transport : undefined)),
        Effect.orElseSucceed(() => undefined),
      )
    : Effect.succeed(undefined);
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

  // On Windows only Vibe needs the hook to launch in a kernel job.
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
          (!groupClaudeProcesses &&
            !ownsProcessSession(input.options.env?.SOLLA_THREAD_ID ?? "")) ||
          input.options.spawnClaudeCodeProcess !== undefined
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

  const emitters = makeClaudeRuntimeEmitters({
    randomUUIDv4,
    makeEventStamp,
    offerRuntimeEvent,
    updateResumeCursor,
  });

  const lifecycle = makeClaudeTurnLifecycle({
    sessions,
    isStoppingAll,
    nowIso,
    makeEventStamp,
    offerRuntimeEvent,
    updateResumeCursor,
    completeAssistantTextBlock: emitters.completeAssistantTextBlock,
    emitRuntimeError: emitters.emitRuntimeError,
    emitThreadTokenUsage: emitters.emitThreadTokenUsage,
    queryCurrentContextUsage: emitters.queryCurrentContextUsage,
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
    sessionTransport,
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
    ensureAssistantTextBlock: emitters.ensureAssistantTextBlock,
    completeAssistantTextBlock: emitters.completeAssistantTextBlock,
    backfillAssistantTextBlocksFromSnapshot: emitters.backfillAssistantTextBlocksFromSnapshot,
    ensureThreadId: emitters.ensureThreadId,
    emitRuntimeError: emitters.emitRuntimeError,
    emitRuntimeWarning: emitters.emitRuntimeWarning,
    emitThreadTokenUsage: emitters.emitThreadTokenUsage,
    emitProposedPlanCompleted: emitters.emitProposedPlanCompleted,
    emitClaudeTaskPlanUpdated: emitters.emitClaudeTaskPlanUpdated,
    completeTurn: lifecycle.completeTurn,
    handleCompactionStepMessage: lifecycle.handleCompactionStepMessage,
    handleStreamExit: lifecycle.handleStreamExit,
    stopSessionInternal: lifecycle.stopSessionInternal,
    requireSession,
  };
});

export type ClaudeAdapterRuntime = Effect.Success<ReturnType<typeof makeClaudeAdapterRuntime>>;
