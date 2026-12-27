/**
 * Prompt stream wiring, transport/MCP proxy startup, query option assembly,
 * and SDK query launch with missing-resume recovery for Claude sessions.
 *
 * @module claudeAdapter/sessionStartup/queryLaunch
 */
import {
  type CanUseTool,
  type Options as ClaudeQueryOptions,
  type PermissionMode,
  type SpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
import { REVIEWER_POLICY } from "../../../../vibe/reviewerPolicy.ts";
import {
  isVibeReviewThreadId,
  type ProviderSessionStartInput,
  type ThreadId,
} from "@t3tools/contracts";
import { AGENT_MODE_RULES } from "@t3tools/shared/agentMode";
import { autoEffortSystemPrompt } from "@t3tools/shared/autoEffort";
import { claudeSessionProxyEnvironment } from "@t3tools/shared/claudeEnvironment";
import { parseCliArgs } from "@t3tools/shared/cliArgs";
import {
  getModelSelectionBooleanOptionValue,
  getModelSelectionStringOptionValue,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import packageJson from "../../../../../package.json" with { type: "json" };
import * as McpProviderSession from "../../../../mcp/McpProviderSession.ts";
import {
  CLAUDE_AUTO_EFFORT_REQUEST_LEVEL,
  CLAUDE_SET_EFFORT_TOOL_DEFINITION,
  type ClaudeAutoEffortState,
  claudeSetEffortReply,
  makeClaudeAutoEffortState,
  readClaudeSetEffortRequest,
} from "../../../claudeAutoEffort.ts";
import { forceTerminateSpawnedClaudeProcess } from "../../../claudeProcessGroup.ts";
import { isMissingClaudeSdkExecutable } from "../../../Drivers/ClaudeExecutable.ts";
import { ProviderAdapterProcessError, ProviderAdapterRequestError } from "../../../Errors.ts";
import { projectCheckHooks } from "../../../projectCheckHook.ts";
import {
  CLAUDE_CODE_NOT_INSTALLED_MESSAGE,
  mapKnownProviderFailure,
} from "../../../providerFailureMessage.ts";
import { providerOverloadRetryReason } from "../../../providerOverloadRetry.ts";
import { isSharedHost } from "../../sharedConversationProtocol.ts";
import { getSharedBackendMaxSubagents } from "../../../sharedConversationRegistry.ts";
import * as SessionAgentContext from "../../../sessionAgentContext.ts";
import { SOLLA_MCP_AGENT_CONTEXT } from "../../../sideChatContext.ts";
import { ensureSollaSkillsPlugin, resolveBundledSkillsDir } from "../../../sollaSkills.ts";
import {
  LOCAL_SERVER_POLICY,
  SOLLA_SCRATCH_DIR_ENV,
  SOLLA_THREAD_ENV,
} from "../../../sollaThreadTag.ts";
import {
  SYSTEM_PROMPT_MEMORY_POLICY,
  WORKSPACE_STORAGE_POLICY,
} from "../../../workspaceStoragePolicy.ts";
import { type ClaudeMcpLocalTool } from "../../ClaudeMcpSdkProxy.ts";
import {
  isClaudeAutoEffort,
  isClaudeUltracodeEffort,
  resolveClaudeApiModelId,
  resolveClaudeEffort,
} from "../../ClaudeProvider.ts";
import {
  CLAUDE_PROXY_API_TIMEOUT_MS,
  CLAUDE_PROXY_FIRST_BYTE_TIMEOUT_MS,
  shouldReportTokenOptimizerSummary,
  startClaudeTokenOptimizerProxy,
  type ClaudeTokenOptimizerState,
} from "../../ClaudeTokenOptimizerProxy.ts";
import {
  resolveAutoCompactionTokenThreshold,
  resolveClaudeUsableContextWindow,
  selectedClaudeContextWindow,
} from "../../ClaudeTokenUsage.ts";
import { encodeJsonStringForDiagnostics } from "../../ClaudeToolClassification.ts";
import {
  getEffectiveClaudeAgentEffort,
  isMissingClaudeResumeSession,
  type readClaudeResumeState,
  toMessage,
} from "../messageHelpers.ts";
import type { ClaudeAdapterRuntime } from "../sessionRuntime.ts";
import {
  CLAUDE_INTERRUPTED_REPLY_NOTE,
  CLAUDE_MONITOR_LIFECYCLE_NOTE,
  CLAUDE_SETTING_SOURCES,
  type ClaudeSessionContext,
  type PromptQueueItem,
  type PromptQueueMessageItem,
  PROVIDER,
} from "../types.ts";

export const makeClaudePromptStream = Effect.fn("makeClaudePromptStream")(function* (input: {
  readonly runtime: Pick<
    ClaudeAdapterRuntime,
    "boundInstanceId" | "sessions" | "makeEventStamp" | "offerRuntimeEvent"
  >;
  readonly threadId: ThreadId;
  readonly contextRef: Ref.Ref<ClaudeSessionContext | undefined>;
}) {
  const {
    runtime: { boundInstanceId, sessions, makeEventStamp, offerRuntimeEvent },
    threadId,
    contextRef,
  } = input;

  const notifyPromptDelivered = Effect.fnUntraced(function* (item: PromptQueueMessageItem) {
    const messageId = item.messageId;
    if (messageId !== undefined) {
      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "message.delivered",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId,
        turnId: item.turnId,
        payload: { messageId },
        providerRefs: {},
      });
    }
    if (item.acceptance !== undefined) {
      yield* Deferred.succeed(item.acceptance, undefined);
      const context = yield* Ref.get(contextRef);
      context?.pendingPromptAcceptances.delete(item.acceptance);
    }
  });

  const promptQueue = yield* Queue.unbounded<PromptQueueItem>();
  const prompt = Stream.fromQueue(promptQueue).pipe(
    Stream.filter((item) => item.type === "message"),
    // Queue.offer is not the native acceptance boundary: the Claude SDK
    // can pull this iterable much later. Revalidate the exact turn here so
    // a completed predecessor's queued steer is never fed to a successor.
    Stream.filterEffect((item) => {
      const target = item.liveSteerTarget;
      if (target === undefined) return Effect.succeed(true);
      return Ref.get(contextRef).pipe(
        Effect.flatMap((context) => {
          const turnState = context?.turnState?.synthetic !== true ? context?.turnState : undefined;
          const accepted =
            target.providerInstanceId === boundInstanceId &&
            context !== undefined &&
            sessions.get(threadId) === context &&
            !context.stopped &&
            context.session.status === "running" &&
            turnState?.turnId === target.activeTurnId;
          if (accepted) return Effect.succeed(true);
          const staleError = new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "turn/steer",
            detail: `Live steer target '${target.activeTurnId}' was no longer the active Claude turn when the SDK requested it.`,
          });
          const acceptance = item.acceptance;
          const reject =
            acceptance === undefined
              ? Effect.void
              : Deferred.fail(acceptance, staleError).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      context?.pendingPromptAcceptances.delete(acceptance);
                    }),
                  ),
                );
          return Effect.logInfo("claude.live-steer.dropped-stale-queue-item", {
            threadId,
            messageId: item.messageId ?? null,
            expectedTurnId: target.activeTurnId,
            activeTurnId: turnState?.turnId ?? null,
          }).pipe(Effect.andThen(reject), Effect.as(false));
        }),
      );
    }),
    // The SDK pulls from this iterable, so an item leaving here is the
    // moment the prompt actually enters the agent loop — the only honest
    // basis for "read". While a turn is running the pull can lag the send
    // by many seconds, and that gap is exactly what the UI reports.
    Stream.tap(notifyPromptDelivered),
    Stream.map((item) => item.message),
    Stream.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause) ? Stream.empty : Stream.failCause(cause),
    ),
    Stream.toAsyncIterable,
  );

  return { promptQueue, prompt };
});

const startClaudeSessionProxies = Effect.fn("startClaudeSessionProxies")(function* (input: {
  readonly runtime: Pick<
    ClaudeAdapterRuntime,
    | "serverConfig"
    | "sessionTransport"
    | "claudeEnvironment"
    | "createMcpProxy"
    | "makeEventStamp"
    | "offerRuntimeEvent"
  >;
  readonly threadId: ThreadId;
  readonly contextRef: Ref.Ref<ClaudeSessionContext | undefined>;
  readonly tokenOptimizerState: ClaudeTokenOptimizerState;
  readonly autoEffort: ClaudeAutoEffortState | undefined;
  readonly mcpSession: ReturnType<typeof McpProviderSession.readMcpProviderSession>;
  readonly runPromise: ReturnType<typeof Effect.runPromiseWith<never>>;
}) {
  const {
    runtime: { serverConfig, claudeEnvironment, createMcpProxy, makeEventStamp, offerRuntimeEvent },
    threadId,
    contextRef,
    tokenOptimizerState,
    autoEffort,
    mcpSession,
    runPromise,
  } = input;

  const autoEffortTools: ReadonlyArray<ClaudeMcpLocalTool> = autoEffort
    ? [
        {
          definition: CLAUDE_SET_EFFORT_TOOL_DEFINITION,
          call: (args) => {
            const request = readClaudeSetEffortRequest(args);
            if (!request.ok) {
              return { isError: true, content: [{ type: "text", text: request.message }] };
            }
            autoEffort.requested = request.requested;
            return {
              content: [
                {
                  type: "text",
                  text: claudeSetEffortReply({
                    requested: request.requested,
                    current: autoEffort.level,
                  }),
                },
              ],
            };
          },
        },
      ]
    : [];

  const reportProxyRetry = Effect.fnUntraced(function* (retry: {
    readonly attempt: number;
    readonly delayMs: number;
    readonly status: number | null;
  }) {
    const context = yield* Ref.get(contextRef);
    if (!context || context.stopped || !context.turnState) return;
    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "session.state.changed",
      ...stamp,
      provider: PROVIDER,
      threadId,
      turnId: context.turnState.turnId,
      payload: {
        state: "running",
        reason: providerOverloadRetryReason({
          attempt: retry.attempt,
          delayMs: retry.delayMs,
        }),
        detail: {
          status: retry.status,
          attempt: retry.attempt,
          delayMs: retry.delayMs,
        },
      },
    });
    yield* Effect.logWarning("claude.transport-proxy.retrying", {
      threadId,
      attempt: retry.attempt,
      delayMs: retry.delayMs,
      status: retry.status,
    });
  });

  // Session-scoped: the optimizer reports cumulative totals on every
  // upstream request, so without this the same line lands in the work log
  // after every tool call.
  let lastTokenOptimizerSummary: string | undefined;
  // This proxy is the Claude transport boundary, not merely an optimizer:
  // it owns retryable upstream failures indefinitely and only lets a final
  // response reach the SDK. Keeping the original request below the SDK is
  // what makes retries invisible: no synthetic user prompt, assistant
  // error item, failed turn, or agent-loop nudge is ever manufactured.
  const transport = yield* input.runtime.sessionTransport;
  const tokenOptimizerProxy = yield* Effect.tryPromise({
    try: () =>
      startClaudeTokenOptimizerProxy({
        transport,
        threadId,
        attachmentsDir: serverConfig.attachmentsDir,
        upstream: claudeEnvironment.ANTHROPIC_BASE_URL,
        state: tokenOptimizerState,
        onError: (cause) =>
          runPromise(
            Effect.logWarning("claude.token-optimizer.telemetry-failed", {
              threadId,
              cause,
            }),
          ),
        onUpstreamFailure: (failure) =>
          runPromise(
            Effect.logWarning("claude.transport-proxy.upstream-failed", {
              threadId,
              ...failure,
            }),
          ),
        onRetry: (retry) => runPromise(reportProxyRetry(retry)),
        // Sizes and timings only, never contents: this is the line that shows
        // which chats were filling the uplink the next time the network drags.
        onUploadAdmitted: (upload) =>
          runPromise(
            Effect.logInfo("claude.transport-proxy.large-upload", {
              threadId,
              path: upload.path,
              requestBytes: upload.requestBytes,
              queuedMs: upload.queuedMs,
              attempt: upload.attempt,
            }),
          ),
        onApplied: async (optimized) => {
          const context = await runPromise(Ref.get(contextRef));
          if (!context || context.stopped) return;
          const saved = optimized.estimatedTokensSaved;
          const pageLabel = `${optimized.pageCount} ${optimized.pageCount === 1 ? "page" : "pages"}`;
          const summary =
            saved !== undefined && saved > 0
              ? `Optimized ${pageLabel} · saved ~${saved.toLocaleString()} tokens`
              : `Optimized ${pageLabel}`;
          if (!shouldReportTokenOptimizerSummary(lastTokenOptimizerSummary, summary)) {
            return;
          }
          lastTokenOptimizerSummary = summary;
          // Background-only: the per-turn "Optimized …" line overwhelmed the
          // visible work log, so keep it out of runtime events entirely.
          await runPromise(
            Effect.logInfo("claude.token-optimizer.applied", {
              threadId: context.session.threadId,
              ...(optimized.turnId ? { turnId: optimized.turnId } : {}),
              summary,
              model: optimized.model,
              compressedChars: optimized.compressedChars,
              pageCount: optimized.pageCount,
              estimatedTextTokens: optimized.estimatedTextTokens,
              estimatedImageTokens: optimized.estimatedImageTokens,
              estimatedNativeTokens: optimized.estimatedNativeTokens,
              estimatedTokensSaved: optimized.estimatedTokensSaved,
              attachmentCount: optimized.attachments.length,
            }),
          );
        },
      }),
    catch: (cause) =>
      new ProviderAdapterProcessError({
        provider: PROVIDER,
        threadId,
        detail: "Failed to start the Claude transport proxy.",
        cause,
      }),
  }).pipe(
    Effect.tapError((cause) =>
      Effect.logWarning("claude.transport-proxy.start-failed", {
        threadId,
        cause,
      }),
    ),
  );
  const closeTokenOptimizerProxyAfterStartupFailure = Effect.promise(() =>
    tokenOptimizerProxy.close(),
  ).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("claude.transport-proxy.startup-cleanup-failed", {
        threadId,
        cause: Cause.pretty(cause),
      }),
    ),
  );
  const mcpProxy = mcpSession
    ? yield* Effect.tryPromise({
        try: () =>
          createMcpProxy({
            endpoint: mcpSession.endpoint,
            authorizationHeader: mcpSession.authorizationHeader,
            ...(autoEffortTools.length > 0 ? { localTools: autoEffortTools } : {}),
          }),
        catch: (cause) =>
          new ProviderAdapterProcessError({
            provider: PROVIDER,
            threadId,
            detail: "Failed to initialize Solla's Claude MCP bridge.",
            cause,
          }),
      }).pipe(Effect.tapError(() => closeTokenOptimizerProxyAfterStartupFailure))
    : undefined;

  return {
    tokenOptimizerProxy,
    mcpProxy,
    closeTokenOptimizerProxyAfterStartupFailure,
  };
});

export const launchClaudeQueryRuntime = Effect.fn("launchClaudeQueryRuntime")(function* (launch: {
  readonly runtime: Pick<
    ClaudeAdapterRuntime,
    | "claudeSettings"
    | "options"
    | "boundInstanceId"
    | "modelCapabilities"
    | "serverConfig"
    | "sessionTransport"
    | "projectCheckStore"
    | "sollaSkillsStore"
    | "claudeEnvironment"
    | "claudeSdkExecutablePath"
    | "createQuery"
    | "spawnClaudeCodeProcess"
    | "createMcpProxy"
    | "makeEventStamp"
    | "offerRuntimeEvent"
  >;
  readonly input: ProviderSessionStartInput;
  readonly threadId: ThreadId;
  readonly resumeState: ReturnType<typeof readClaudeResumeState>;
  readonly existingResumeSessionId: string | undefined;
  readonly newSessionId: string | undefined;
  readonly missingResumeFallbackSessionId: string | undefined;
  readonly prompt: AsyncIterable<import("@anthropic-ai/claude-agent-sdk").SDKUserMessage>;
  readonly canUseTool: CanUseTool;
  readonly onElicitation: NonNullable<ClaudeQueryOptions["onElicitation"]>;
  readonly contextRef: Ref.Ref<ClaudeSessionContext | undefined>;
  readonly tokenOptimizerState: ClaudeTokenOptimizerState;
  readonly runPromise: ReturnType<typeof Effect.runPromiseWith<never>>;
}) {
  const {
    runtime,
    input,
    threadId,
    resumeState,
    existingResumeSessionId,
    newSessionId,
    missingResumeFallbackSessionId,
    prompt,
    canUseTool,
    onElicitation,
    contextRef,
    tokenOptimizerState,
    runPromise,
  } = launch;
  const {
    claudeSettings,
    options,
    boundInstanceId,
    modelCapabilities,
    serverConfig,
    projectCheckStore,
    sollaSkillsStore,
    claudeEnvironment,
    claudeSdkExecutablePath,
    createQuery,
    spawnClaudeCodeProcess,
  } = runtime;

  let spawnedProcess: SpawnedProcess | undefined;
  const trackingSpawnClaudeCodeProcess: NonNullable<
    ClaudeQueryOptions["spawnClaudeCodeProcess"]
  > = (spawnOptions) => {
    const child = spawnClaudeCodeProcess(spawnOptions);
    spawnedProcess = child;
    return child;
  };

  let effectiveSessionId = existingResumeSessionId ?? newSessionId;
  let effectiveResumeSessionAt = resumeState?.resumeSessionAt;

  const claudeBinaryPath = claudeSdkExecutablePath;
  if (
    options?.createQuery === undefined &&
    (yield* isMissingClaudeSdkExecutable(claudeBinaryPath))
  ) {
    return yield* new ProviderAdapterProcessError({
      provider: PROVIDER,
      threadId,
      detail: CLAUDE_CODE_NOT_INSTALLED_MESSAGE,
    });
  }
  const reviewer = isVibeReviewThreadId(threadId);
  const extraArgs = parseCliArgs(claudeSettings.launchArgs).flags;
  const modelSelection =
    input.modelSelection?.instanceId === boundInstanceId ? input.modelSelection : undefined;
  const caps = modelCapabilities(modelSelection?.model);
  const descriptors = getProviderOptionDescriptors({ caps });
  const apiModelId = modelSelection ? resolveClaudeApiModelId(modelSelection) : undefined;
  if (
    (options?.supportsThinkingDisplay?.() || modelSelection?.model === "claude-opus-5-5") &&
    !("thinking-display" in extraArgs)
  ) {
    // New models put progress updates in thinking blocks. Set this for all
    // sessions on a supporting CLI so mid-session model switches work too.
    extraArgs["thinking-display"] = "summarized";
  }

  const initialContextWindow = selectedClaudeContextWindow(modelSelection);
  const autoCompactionBaseWindow = resolveClaudeUsableContextWindow(initialContextWindow);
  const autoCompactWindow = resolveAutoCompactionTokenThreshold({
    maxTokens: autoCompactionBaseWindow,
    thresholdPercentage: input.autoCompactionThresholdPercentage,
  });
  const rawEffort = getModelSelectionStringOptionValue(modelSelection, "effort");
  const effort = resolveClaudeEffort(caps, rawEffort) ?? null;
  const fastModeSupported = descriptors.some(
    (descriptor) => descriptor.type === "boolean" && descriptor.id === "fastMode",
  );
  const thinkingSupported = descriptors.some(
    (descriptor) => descriptor.type === "boolean" && descriptor.id === "thinking",
  );
  const selectedFastMode = getModelSelectionBooleanOptionValue(modelSelection, "fastMode");
  const fastMode =
    fastModeSupported && typeof selectedFastMode === "boolean" ? selectedFastMode : undefined;
  const thinking = thinkingSupported
    ? getModelSelectionBooleanOptionValue(modelSelection, "thinking")
    : undefined;
  const ultracode = isClaudeUltracodeEffort(effort);
  const autoEffort = isClaudeAutoEffort(effort)
    ? makeClaudeAutoEffortState({
        resumedLevel: resumeState?.effort,
        resumed: existingResumeSessionId !== undefined,
      })
    : undefined;
  // An Auto session starts at the level it stopped at, so that resuming
  // does not read as a level change.
  const effectiveEffort =
    autoEffort?.level ?? getEffectiveClaudeAgentEffort(effort, modelSelection?.model);
  tokenOptimizerState.pinnedEffort = autoEffort ? CLAUDE_AUTO_EFFORT_REQUEST_LEVEL : undefined;

  const runtimeModeToPermission: Record<string, PermissionMode> = {
    "auto-accept-edits": "acceptEdits",
    auto: "auto",
    "full-access": "bypassPermissions",
  };
  const permissionMode = runtimeModeToPermission[input.runtimeMode];
  const settings = {
    ...(typeof thinking === "boolean" ? { alwaysThinkingEnabled: thinking } : {}),
    ...(fastMode !== undefined ? { fastMode } : {}),
    ...(ultracode ? { ultracode: true } : {}),
    ...(autoCompactWindow !== undefined ? { autoCompactEnabled: true, autoCompactWindow } : {}),
  };
  const mcpSession = McpProviderSession.readMcpProviderSession(input.threadId);
  const { tokenOptimizerProxy, mcpProxy, closeTokenOptimizerProxyAfterStartupFailure } =
    yield* startClaudeSessionProxies({
      runtime,
      threadId,
      contextRef,
      tokenOptimizerState,
      autoEffort,
      mcpSession,
      runPromise,
    });

  const queryEnvironment = {
    ...claudeEnvironment,
    // Servers the agent starts inherit this, so the browser's server list
    // can say which chat started them.
    [SOLLA_THREAD_ENV]: input.threadId,
    ...(input.scratchDir ? { [SOLLA_SCRATCH_DIR_ENV]: input.scratchDir } : {}),
    // Solla owns retries below the SDK. Disabling the CLI's bounded retry
    // batch prevents its 10-attempt exhaustion result from entering chat.
    CLAUDE_CODE_MAX_RETRIES: "0",
    CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS:
      claudeEnvironment.CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS ??
      String(CLAUDE_PROXY_FIRST_BYTE_TIMEOUT_MS),
    API_TIMEOUT_MS: claudeEnvironment.API_TIMEOUT_MS ?? String(CLAUDE_PROXY_API_TIMEOUT_MS),
    // Keeps MCP tool schemas out of the request until the agent asks for
    // one. "auto" would send them all in full while they fit under a share
    // of the window, which Solla's do on 1M models. A value the person set
    // for this instance wins.
    ENABLE_TOOL_SEARCH: claudeEnvironment.ENABLE_TOOL_SEARCH ?? "true",
    ...claudeSessionProxyEnvironment(claudeEnvironment, tokenOptimizerProxy.baseUrl),
  };
  // Fixed text only: anything that changed per turn here would discard the
  // cached conversation. The agent or side-chat context is fixed for the
  // thread, and ProviderService repeats it on a message if it changes.
  const sessionAgentContext = SessionAgentContext.readSessionAgentContext(input.threadId);
  const projectCheck = reviewer ? undefined : projectCheckStore?.read(input.threadId);
  // Skills are progressive: only names and descriptions load until used.
  const sollaSkillsPlugin =
    !reviewer && (sollaSkillsStore?.isEnabled(input.threadId) ?? false)
      ? yield* Effect.tryPromise(() =>
          resolveBundledSkillsDir().then((bundledDir) =>
            ensureSollaSkillsPlugin(serverConfig.stateDir, packageJson.version, bundledDir),
          ),
        ).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("claude.solla-skills.write-failed", { threadId, cause }).pipe(
              Effect.as(undefined),
            ),
          ),
        )
      : undefined;
  const systemPromptAppend = [
    CLAUDE_INTERRUPTED_REPLY_NOTE,
    CLAUDE_MONITOR_LIFECYCLE_NOTE,
    ...(mcpSession ? [SOLLA_MCP_AGENT_CONTEXT] : []),
    ...(reviewer ? [REVIEWER_POLICY] : []),
    AGENT_MODE_RULES,
    LOCAL_SERVER_POLICY,
    WORKSPACE_STORAGE_POLICY,
    SYSTEM_PROMPT_MEMORY_POLICY,
    ...(sessionAgentContext ? [sessionAgentContext.text] : []),
    ...(autoEffort ? [autoEffortSystemPrompt(mcpProxy !== undefined)] : []),
  ].join("\n\n");
  SessionAgentContext.recordSessionAgentContextDelivered(input.threadId, sessionAgentContext);
  const queryOptions: ClaudeQueryOptions = {
    ...(input.cwd ? { cwd: input.cwd } : {}),
    ...(apiModelId ? { model: apiModelId } : {}),
    pathToClaudeCodeExecutable: claudeBinaryPath,
    ...(isSharedHost(input.threadId) && getSharedBackendMaxSubagents() <= 1
      ? { disallowedTools: ["Task", "Agent"] }
      : {}),
    systemPrompt: {
      type: "preset",
      preset: "claude_code",
      ...(systemPromptAppend.length > 0 ? { append: systemPromptAppend } : {}),
    },
    settingSources: [...CLAUDE_SETTING_SOURCES],
    // `ultracode` is a Claude Code setting, not an API effort level. It is
    // normalized to `xhigh` above and paired with `settings.ultracode`.
    ...(effectiveEffort
      ? {
          effort: effectiveEffort as unknown as NonNullable<ClaudeQueryOptions["effort"]>,
        }
      : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(permissionMode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
    ...(Object.keys(settings).length > 0 ? { settings } : {}),
    ...(existingResumeSessionId ? { resume: existingResumeSessionId } : {}),
    ...(existingResumeSessionId && resumeState?.forkSession === true ? { forkSession: true } : {}),
    ...(newSessionId ? { sessionId: newSessionId } : {}),
    includePartialMessages: true,
    canUseTool,
    onElicitation,
    env: queryEnvironment,
    ...(input.cwd ? { additionalDirectories: [input.cwd] } : {}),
    ...(Object.keys(extraArgs).length > 0 ? { extraArgs } : {}),
    ...(projectCheck ? { hooks: projectCheckHooks(projectCheck) } : {}),
    ...(sollaSkillsPlugin
      ? { plugins: [{ type: "local" as const, path: sollaSkillsPlugin }] }
      : {}),
    ...(mcpProxy
      ? {
          mcpServers: {
            "t3-code": mcpProxy.serverConfig,
          },
        }
      : {}),
    ...(options?.createQuery === undefined || options?.spawnClaudeCodeProcess !== undefined
      ? { spawnClaudeCodeProcess: trackingSpawnClaudeCodeProcess }
      : {}),
  };

  yield* Effect.annotateCurrentSpan({
    "provider.kind": PROVIDER,
    "provider.thread_id": threadId,
    "provider.runtime_mode": input.runtimeMode,
    "claude.resume.source":
      existingResumeSessionId !== undefined ? "resume-session" : "generated-session",
    "claude.resume.thread_id": resumeState?.threadId ?? "",
    "claude.resume.session_id": existingResumeSessionId ?? "",
    "claude.resume.session_at": resumeState?.resumeSessionAt ?? "",
    "claude.resume.turn_count": resumeState?.turnCount ?? -1,
    "claude.query.cwd": input.cwd ?? "",
    "claude.query.model": apiModelId ?? "",
    "claude.query.effort": effectiveEffort ?? "",
    "claude.query.permission_mode": permissionMode ?? "",
    "claude.query.allow_dangerously_skip_permissions": permissionMode === "bypassPermissions",
    "claude.query.resume": existingResumeSessionId ?? "",
    "claude.query.session_id": newSessionId ?? "",
    "claude.query.include_partial_messages": true,
    "claude.query.additional_directories": input.cwd ? [input.cwd] : [],
    "claude.query.setting_sources": [...CLAUDE_SETTING_SOURCES],
    "claude.query.settings_json": encodeJsonStringForDiagnostics(settings) ?? "",
    "claude.query.extra_args_json": encodeJsonStringForDiagnostics(extraArgs) ?? "",
    "claude.query.path_to_executable": claudeBinaryPath,
  });

  const startQueryRuntime = (queryOpts: ClaudeQueryOptions) =>
    Effect.tryPromise({
      try: async () =>
        await createQuery({
          prompt,
          options: queryOpts,
        }),
      catch: (cause) =>
        new ProviderAdapterProcessError({
          provider: PROVIDER,
          threadId,
          detail:
            mapKnownProviderFailure(toMessage(cause, "")) ??
            "Failed to start Claude runtime session.",
          cause,
        }),
    });

  const recoverMissingResumeSession = Effect.fnUntraced(function* (
    cause: ProviderAdapterProcessError,
  ) {
    if (
      existingResumeSessionId === undefined ||
      missingResumeFallbackSessionId === undefined ||
      !isMissingClaudeResumeSession(cause)
    ) {
      return yield* cause;
    }

    const freshQueryOptions: ClaudeQueryOptions = {
      ...queryOptions,
      sessionId: missingResumeFallbackSessionId,
    };
    delete freshQueryOptions.resume;
    delete freshQueryOptions.forkSession;
    effectiveSessionId = missingResumeFallbackSessionId;
    effectiveResumeSessionAt = undefined;
    forceTerminateSpawnedClaudeProcess(spawnedProcess);
    spawnedProcess = undefined;

    yield* Effect.logWarning("claude.resume.session-missing", {
      threadId,
      action: "start-fresh-session",
    });
    yield* Effect.annotateCurrentSpan({
      "claude.resume.recovered_missing_session": true,
      "claude.query.resume": "",
      "claude.query.session_id": missingResumeFallbackSessionId,
    });
    return yield* startQueryRuntime(freshQueryOptions);
  });

  const cleanupProxiesOnStartupError = Effect.fnUntraced(function* () {
    forceTerminateSpawnedClaudeProcess(spawnedProcess);
    spawnedProcess = undefined;
    if (mcpProxy) {
      yield* Effect.promise(() => mcpProxy.close()).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("claude.mcp-bridge.startup-cleanup-failed", {
            threadId,
            cause: Cause.pretty(cause),
          }),
        ),
      );
    }
    yield* closeTokenOptimizerProxyAfterStartupFailure;
  });

  const queryRuntime = yield* startQueryRuntime(queryOptions).pipe(
    Effect.catch(recoverMissingResumeSession),
    Effect.tapError(() => cleanupProxiesOnStartupError()),
  );

  return {
    queryRuntime,
    spawnedProcess,
    mcpProxy,
    tokenOptimizerProxy,
    modelSelection,
    apiModelId,
    effectiveEffort,
    fastMode,
    permissionMode,
    initialContextWindow,
    autoCompactionBaseWindow,
    autoEffort,
    effectiveSessionId,
    effectiveResumeSessionAt,
  };
});
