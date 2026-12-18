import { type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { RuntimeTaskId, TurnId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { claudeEffortChangeKeptCache } from "../../../claudeAutoEffort.ts";
import {
  isRetryableUpstreamStatus,
  providerOverloadExhaustedMessage,
} from "../../../providerOverloadRetry.ts";
import {
  claudePromptCacheTtlMs,
  claudeUsageInputTokens,
  finiteNonNegativeInteger,
} from "../../ClaudeTokenUsage.ts";
import {
  asCanonicalTurnId,
  describeClaudeSubagentStep,
  extractExitPlanModePlan,
  isClaudeUserAbortDiagnostic,
  nativeProviderRefs,
  turnStatusFromResult,
} from "../messageHelpers.ts";
import type { ClaudeAdapterRuntime } from "../sessionRuntime.ts";
import {
  type ClaudeSessionContext,
  PROVIDER,
  rememberMonitorTool,
  subagentTaskIdForMessage,
} from "../types.ts";

export function makeAssistantResultHandlers(runtime: ClaudeAdapterRuntime) {
  const {
    effortChangeRestartsCache,
    nowIso,
    randomUUIDv4,
    makeEventStamp,
    offerRuntimeEvent,
    updateResumeCursor,
    backfillAssistantTextBlocksFromSnapshot,
    emitRuntimeError,
    emitProposedPlanCompleted,
    completeTurn,
  } = runtime;

  /**
   * Reports a subagent's tool call as task progress when the SDK will not.
   * One live row per task downstream, so this costs a row update per step.
   */
  const reportSubagentStep = Effect.fn("reportSubagentStep")(function* (
    context: ClaudeSessionContext,
    message: Extract<SDKMessage, { type: "assistant" }>,
  ) {
    const taskId = subagentTaskIdForMessage(context.subagentTasks, message);
    const task = taskId === undefined ? undefined : context.subagentTasks.get(taskId);
    if (taskId === undefined || task === undefined || task.reportsProgress) return;

    const content: ReadonlyArray<unknown> = Array.isArray(message.message?.content)
      ? message.message.content
      : [];
    let step: { readonly toolName: string; readonly description: string } | undefined;
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const toolUse = block as { type?: unknown; name?: unknown; input?: unknown };
      if (toolUse.type !== "tool_use" || typeof toolUse.name !== "string") continue;
      task.toolUses += 1;
      step = {
        toolName: toolUse.name,
        description: describeClaudeSubagentStep(
          toolUse.name,
          toolUse.input && typeof toolUse.input === "object"
            ? (toolUse.input as Record<string, unknown>)
            : {},
        ),
      };
    }
    if (!step) return;

    const stamp = yield* makeEventStamp();
    const nowMs = yield* Clock.currentTimeMillis;
    yield* offerRuntimeEvent({
      type: "task.progress",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
      payload: {
        taskId: RuntimeTaskId.make(taskId),
        description: step.description,
        lastToolName: step.toolName,
        // No token total: only the SDK knows it, and readers treat a missing
        // one as unknown.
        usage: {
          tool_uses: task.toolUses,
          duration_ms: Math.max(0, nowMs - task.startedAtMs),
        },
      },
      providerRefs: nativeProviderRefs(context),
      // The step, not the message: a subagent's Write carries a whole file.
      raw: {
        source: "claude.sdk.message",
        method: "claude/assistant/subagent-step",
        payload: { parent_tool_use_id: message.parent_tool_use_id, tool_name: step.toolName },
      },
    });
  });

  /**
   * Records what a main-conversation request read from the prompt cache, and
   * judges the first request after an Auto effort change by it. A change that
   * discarded the cache after all stops later ones from lowering the level
   * through a warm cache.
   */
  const observeAutoEffortPrompt = Effect.fn("observeAutoEffortPrompt")(function* (
    context: ClaudeSessionContext,
    usage: unknown,
  ) {
    const autoEffort = context.autoEffort;
    if (!autoEffort || !usage || typeof usage !== "object") return;
    const promptTokens = claudeUsageInputTokens(usage as Record<string, unknown>);
    if (promptTokens === 0) return;
    const reading = {
      promptTokens,
      cacheReadTokens:
        finiteNonNegativeInteger((usage as Record<string, unknown>).cache_read_input_tokens) ?? 0,
      atMs: yield* Clock.currentTimeMillis,
    };
    const before = autoEffort.switchedAfter;
    autoEffort.switchedAfter = undefined;
    autoEffort.lastPrompt = reading;
    if (before === undefined) return;
    const kept = claudeEffortChangeKeptCache(before, reading);
    if (kept === undefined) return;
    const model = context.currentApiModelId ?? "";
    if (kept) {
      yield* Effect.logInfo("claude.auto-effort.change-kept-cache", {
        threadId: context.session.threadId,
        model,
        promptTokens: before.promptTokens,
        cacheReadTokens: reading.cacheReadTokens,
      });
      return;
    }
    effortChangeRestartsCache.add(model);
    yield* Effect.logWarning("claude.auto-effort.change-restarted-cache", {
      threadId: context.session.threadId,
      model,
      promptTokens: before.promptTokens,
      cacheReadTokens: reading.cacheReadTokens,
    });
  });

  const handleAssistantMessage = Effect.fn("handleAssistantMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (message.type !== "assistant") {
      return;
    }

    // Claude emits API failures as synthetic assistant snapshots, including
    // Request timed out. They are transport diagnostics, not model output.
    if (message.error !== undefined) {
      if (message.parent_tool_use_id == null) {
        context.lastApiError = {
          message:
            message.message.content
              .flatMap((block) => (block.type === "text" ? [block.text] : []))
              .join("\n") || `Claude API error: ${message.error}`,
          retryable: message.error === "server_error" || message.error === "overloaded",
        };
      }
      return;
    }
    if (message.parent_tool_use_id == null) {
      context.lastApiError = undefined;
      context.promptCacheTtlMs =
        claudePromptCacheTtlMs(message.message?.usage) ?? context.promptCacheTtlMs;
      yield* observeAutoEffortPrompt(context, message.message?.usage);
    } else yield* reportSubagentStep(context, message);

    // Auto-start a synthetic turn for assistant messages that arrive without
    // an active turn (e.g., background agent/subagent responses between user prompts).
    if (!context.turnState) {
      const turnId = TurnId.make(yield* randomUUIDv4);
      const startedAt = yield* nowIso;
      context.turnState = {
        turnId,
        startedAt,
        synthetic: true,
        items: [],
        assistantTextBlocks: new Map(),
        assistantTextBlockOrder: [],
        capturedProposedPlanKeys: new Set(),
        nextSyntheticAssistantBlockIndex: -1,
      };
      const { lastError: _clearedLastError, ...sessionWithoutLastError } = context.session;
      context.session = {
        ...sessionWithoutLastError,
        status: "running",
        activeTurnId: turnId,
        updatedAt: startedAt,
      };
      const turnStartedStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "turn.started",
        eventId: turnStartedStamp.eventId,
        provider: PROVIDER,
        createdAt: turnStartedStamp.createdAt,
        threadId: context.session.threadId,
        turnId,
        payload: {},
        providerRefs: {
          ...nativeProviderRefs(context),
          providerTurnId: turnId,
        },
        raw: {
          source: "claude.sdk.message",
          method: "claude/synthetic-turn-start",
          payload: {},
        },
      });
    }

    const content = message.message?.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== "object") {
          continue;
        }
        const toolUse = block as {
          type?: unknown;
          id?: unknown;
          name?: unknown;
          input?: unknown;
        };
        if (
          toolUse.type === "tool_use" &&
          typeof toolUse.id === "string" &&
          typeof toolUse.name === "string"
        ) {
          rememberMonitorTool(context, toolUse.id, toolUse.name);
        }
        if (toolUse.type !== "tool_use" || toolUse.name !== "ExitPlanMode") {
          continue;
        }
        const planMarkdown = extractExitPlanModePlan(toolUse.input);
        if (!planMarkdown) {
          continue;
        }
        yield* emitProposedPlanCompleted(context, {
          planMarkdown,
          toolUseId: typeof toolUse.id === "string" ? toolUse.id : undefined,
          rawSource: "claude.sdk.message",
          rawMethod: "claude/assistant",
          rawPayload: message,
        });
      }
    }

    if (context.turnState) {
      context.turnState.items.push(message.message);
      yield* backfillAssistantTextBlocksFromSnapshot(context, message);
    }

    context.lastAssistantUuid = message.uuid;
    yield* updateResumeCursor(context);
  });

  const handleResultMessage = Effect.fn("handleResultMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (message.type !== "result") {
      return;
    }

    const status = turnStatusFromResult(message);
    const providerErrorMessage =
      (message.subtype === "success" && !message.is_error) || isClaudeUserAbortDiagnostic(message)
        ? undefined
        : ((status === "failed" ? context.lastApiError?.message : undefined) ??
          (message.subtype === "success" ? message.result : message.errors[0]));
    const overloadRetriesExhausted =
      status === "failed" &&
      context.lastOverloadRetry !== undefined &&
      context.lastOverloadRetry.attempt >= context.lastOverloadRetry.maxRetries;
    const errorMessage = overloadRetriesExhausted
      ? providerOverloadExhaustedMessage(providerErrorMessage)
      : providerErrorMessage;
    const failureKind =
      status === "failed" &&
      (overloadRetriesExhausted ||
        context.lastApiError?.retryable === true ||
        (message.subtype === "success" && isRetryableUpstreamStatus(message.api_error_status)))
        ? ("retryable-upstream" as const)
        : undefined;

    if (status === "failed") {
      yield* emitRuntimeError(
        context,
        errorMessage ?? "Claude turn failed.",
        undefined,
        failureKind,
      );
    }

    yield* completeTurn(context, status, errorMessage, message, failureKind);
  });

  return {
    handleAssistantMessage,
    handleResultMessage,
  };
}
