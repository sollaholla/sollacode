/**
 * SDK stream and message event handlers for the Claude Agent adapter.
 *
 * Translates incoming `@anthropic-ai/claude-agent-sdk` stream, user, assistant,
 * result, system, and telemetry frames into canonical provider runtime events.
 *
 * @module claudeAdapter/streamEventHandlers
 */
import { type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { RuntimeTaskId, TurnId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { claudeEffortChangeKeptCache } from "../../claudeAutoEffort.ts";
import { ProviderAdapterProcessError } from "../../Errors.ts";
import { PROJECT_CHECK_FAILED_WORKLOG_SUMMARY } from "../../projectCheckHook.ts";
import {
  isRetryableUpstreamStatus,
  providerOverloadExhaustedMessage,
  providerOverloadRetryReason,
} from "../../providerOverloadRetry.ts";
import { isTodoWriteTool, planStepsFromTodoInput } from "../../todoPlanSteps.ts";
import {
  claudePromptCacheTtlMs,
  claudeUsageInputTokens,
  compactBoundaryTokenUsageSnapshot,
  finiteNonNegativeInteger,
  normalizeClaudeActiveTokenUsage,
} from "../ClaudeTokenUsage.ts";
import {
  applyClaudeTaskToolResult,
  classifyToolItemType,
  readClaudeToolUseResult,
  summarizeToolRequest,
  titleForTool,
  type ToolInFlight,
} from "../ClaudeToolClassification.ts";
import {
  asCanonicalTurnId,
  asRuntimeItemId,
  decodeUnknownMessageType,
  decodeUnknownSubtype,
  describeClaudeSubagentStep,
  extractContentBlockText,
  extractExitPlanModePlan,
  IGNORED_WIRE_ONLY_SYSTEM_SUBTYPES,
  isClaudeMonitorExpiryEvent,
  isClaudeUserAbortDiagnostic,
  nativeProviderRefs,
  parseClaudeTaskNotificationsFromUserMessage,
  readTaskStopTargetId,
  sdkNativeMethod,
  streamKindFromDeltaType,
  toolInputFingerprint,
  toolResultBlocksFromUserMessage,
  toolResultStreamKind,
  tryParseJsonRecord,
  turnStatusFromResult,
} from "./messageHelpers.ts";
import type { ClaudeAdapterRuntime } from "./sessionRuntime.ts";
import {
  type AssistantTextBlockState,
  BACKGROUND_TASK_ROSTER_GRACE_MS,
  clearTrackedBackgroundTask,
  type ClaudeSessionContext,
  PROVIDER,
  rememberMonitorTool,
  subagentTaskIdForMessage,
} from "./types.ts";

export function makeClaudeStreamEventHandlers(runtime: ClaudeAdapterRuntime) {
  const {
    effortChangeRestartsCache,
    nowIso,
    randomUUIDv4,
    makeEventStamp,
    offerRuntimeEvent,
    logUnknownSdkMessage,
    logNativeSdkMessage,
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
  } = runtime;

  const handleStreamEvent = Effect.fn("handleStreamEvent")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (message.type !== "stream_event") {
      return;
    }

    const { event } = message;

    if (event.type === "message_start" && message.parent_tool_use_id == null) {
      // A request refreshes the cache it reads when it starts, whether or not
      // it writes a new entry, so this is where the lifetime counts from.
      context.lastRequestAtMs = yield* Clock.currentTimeMillis;
      context.promptCacheTtlMs =
        claudePromptCacheTtlMs(event.message.usage) ?? context.promptCacheTtlMs;
    }

    if (event.type === "message_delta") {
      if (message.parent_tool_use_id !== null && message.parent_tool_use_id !== undefined) {
        return;
      }

      const snapshot = normalizeClaudeActiveTokenUsage(
        event.usage,
        context.autoCompactionBaseWindow ?? context.lastKnownContextWindow,
        context.lastKnownTotalProcessedTokens,
      );
      yield* emitThreadTokenUsage(context, snapshot, {
        rawMethod: "claude/stream_event/message_delta",
        rawPayload: message,
      });
      return;
    }

    if (event.type === "content_block_delta") {
      if (
        (event.delta.type === "text_delta" || event.delta.type === "thinking_delta") &&
        context.turnState
      ) {
        const deltaText =
          event.delta.type === "text_delta"
            ? event.delta.text
            : typeof event.delta.thinking === "string"
              ? event.delta.thinking
              : "";
        if (deltaText.length === 0) {
          return;
        }
        const streamKind = streamKindFromDeltaType(event.delta.type);
        const assistantBlockEntry =
          event.delta.type === "text_delta"
            ? yield* ensureAssistantTextBlock(context, event.index)
            : context.turnState.assistantTextBlocks.get(event.index)
              ? {
                  blockIndex: event.index,
                  block: context.turnState.assistantTextBlocks.get(
                    event.index,
                  ) as AssistantTextBlockState,
                }
              : undefined;
        if (assistantBlockEntry?.block && event.delta.type === "text_delta") {
          assistantBlockEntry.block.emittedTextDelta = true;
        }
        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "content.delta",
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: context.session.threadId,
          turnId: context.turnState.turnId,
          ...(assistantBlockEntry?.block
            ? {
                itemId: asRuntimeItemId(assistantBlockEntry.block.itemId),
              }
            : {}),
          payload: {
            streamKind,
            delta: deltaText,
          },
          providerRefs: nativeProviderRefs(context),
          raw: {
            source: "claude.sdk.message",
            method: "claude/stream_event/content_block_delta",
            payload: message,
          },
        });
        return;
      }

      if (event.delta.type === "input_json_delta") {
        const tool = context.inFlightTools.get(event.index);
        if (!tool || typeof event.delta.partial_json !== "string") {
          return;
        }

        const partialInputJson = tool.partialInputJson + event.delta.partial_json;
        const parsedInput = tryParseJsonRecord(partialInputJson);
        const detail = parsedInput ? summarizeToolRequest(tool.toolName, parsedInput) : tool.detail;
        let nextTool: ToolInFlight = {
          ...tool,
          partialInputJson,
          ...(parsedInput ? { input: parsedInput } : {}),
          ...(detail ? { detail } : {}),
        };

        const nextFingerprint =
          parsedInput && Object.keys(parsedInput).length > 0
            ? toolInputFingerprint(parsedInput)
            : undefined;
        context.inFlightTools.set(event.index, nextTool);

        if (
          !parsedInput ||
          !nextFingerprint ||
          tool.lastEmittedInputFingerprint === nextFingerprint
        ) {
          return;
        }

        nextTool = {
          ...nextTool,
          lastEmittedInputFingerprint: nextFingerprint,
        };
        context.inFlightTools.set(event.index, nextTool);

        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "item.updated",
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState
            ? {
                turnId: asCanonicalTurnId(context.turnState.turnId),
              }
            : {}),
          itemId: asRuntimeItemId(nextTool.itemId),
          payload: {
            itemType: nextTool.itemType,
            status: "inProgress",
            title: nextTool.title,
            ...(nextTool.detail ? { detail: nextTool.detail } : {}),
            data: {
              toolName: nextTool.toolName,
              input: nextTool.input,
            },
          },
          providerRefs: nativeProviderRefs(context, {
            providerItemId: nextTool.itemId,
          }),
          raw: {
            source: "claude.sdk.message",
            method: "claude/stream_event/content_block_delta/input_json_delta",
            payload: message,
          },
        });

        // Emit plan update when TodoWrite input is parsed
        if (parsedInput && isTodoWriteTool(nextTool.toolName)) {
          const planSteps = planStepsFromTodoInput(parsedInput);
          if (planSteps && planSteps.length > 0) {
            const planStamp = yield* makeEventStamp();
            yield* offerRuntimeEvent({
              type: "turn.plan.updated",
              eventId: planStamp.eventId,
              provider: PROVIDER,
              createdAt: planStamp.createdAt,
              threadId: context.session.threadId,
              ...(context.turnState
                ? {
                    turnId: asCanonicalTurnId(context.turnState.turnId),
                  }
                : {}),
              payload: {
                plan: planSteps,
              },
              providerRefs: nativeProviderRefs(context),
            });
          }
        }
      }
      return;
    }

    if (event.type === "content_block_start") {
      const { index, content_block: block } = event;
      if (block.type === "text") {
        yield* ensureAssistantTextBlock(context, index, {
          fallbackText: extractContentBlockText(block),
        });
        return;
      }
      if (
        block.type !== "tool_use" &&
        block.type !== "server_tool_use" &&
        block.type !== "mcp_tool_use"
      ) {
        return;
      }

      const toolName = block.name;
      const itemType = classifyToolItemType(toolName);
      const toolInput =
        typeof block.input === "object" && block.input !== null
          ? (block.input as Record<string, unknown>)
          : {};
      const itemId = block.id;
      rememberMonitorTool(context, itemId, toolName);
      const detail = summarizeToolRequest(toolName, toolInput);
      const inputFingerprint =
        Object.keys(toolInput).length > 0 ? toolInputFingerprint(toolInput) : undefined;

      const tool: ToolInFlight = {
        itemId,
        itemType,
        toolName,
        title: titleForTool(itemType),
        detail,
        input: toolInput,
        partialInputJson: "",
        ...(inputFingerprint ? { lastEmittedInputFingerprint: inputFingerprint } : {}),
      };
      context.inFlightTools.set(index, tool);

      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "item.started",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
        itemId: asRuntimeItemId(tool.itemId),
        payload: {
          itemType: tool.itemType,
          status: "inProgress",
          title: tool.title,
          ...(tool.detail ? { detail: tool.detail } : {}),
          data: {
            toolName: tool.toolName,
            input: toolInput,
          },
        },
        providerRefs: nativeProviderRefs(context, {
          providerItemId: tool.itemId,
        }),
        raw: {
          source: "claude.sdk.message",
          method: "claude/stream_event/content_block_start",
          payload: message,
        },
      });
      return;
    }

    if (event.type === "content_block_stop") {
      const { index } = event;
      const assistantBlock = context.turnState?.assistantTextBlocks.get(index);
      if (assistantBlock) {
        assistantBlock.streamClosed = true;
        yield* completeAssistantTextBlock(context, assistantBlock, {
          rawMethod: "claude/stream_event/content_block_stop",
          rawPayload: message,
        });
        return;
      }
      const tool = context.inFlightTools.get(index);
      if (!tool) {
        return;
      }
    }
  });

  const handleUserMessage = Effect.fn("handleUserMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (message.type !== "user") {
      return;
    }

    if (context.turnState) {
      context.turnState.items.push(message.message);
    }

    for (const toolResult of toolResultBlocksFromUserMessage(message)) {
      const toolEntry = Array.from(context.inFlightTools.entries()).find(
        ([, tool]) => tool.itemId === toolResult.toolUseId,
      );
      if (!toolEntry) {
        continue;
      }

      const [index, tool] = toolEntry;
      const itemStatus = toolResult.isError ? "failed" : "completed";
      const toolUseResult = readClaudeToolUseResult(message);
      const toolData = {
        toolName: tool.toolName,
        input: tool.input,
        result: toolResult.block,
      };

      const updatedStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "item.updated",
        eventId: updatedStamp.eventId,
        provider: PROVIDER,
        createdAt: updatedStamp.createdAt,
        threadId: context.session.threadId,
        ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
        itemId: asRuntimeItemId(tool.itemId),
        payload: {
          itemType: tool.itemType,
          status: toolResult.isError ? "failed" : "inProgress",
          title: tool.title,
          ...(tool.detail ? { detail: tool.detail } : {}),
          data: toolData,
        },
        providerRefs: nativeProviderRefs(context, {
          providerItemId: tool.itemId,
        }),
        raw: {
          source: "claude.sdk.message",
          method: "claude/user",
          payload: message,
        },
      });

      const streamKind = toolResultStreamKind(tool.itemType);
      if (streamKind && toolResult.text.length > 0 && context.turnState) {
        const deltaStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "content.delta",
          eventId: deltaStamp.eventId,
          provider: PROVIDER,
          createdAt: deltaStamp.createdAt,
          threadId: context.session.threadId,
          turnId: context.turnState.turnId,
          itemId: asRuntimeItemId(tool.itemId),
          payload: {
            streamKind,
            delta: toolResult.text,
          },
          providerRefs: nativeProviderRefs(context, {
            providerItemId: tool.itemId,
          }),
          raw: {
            source: "claude.sdk.message",
            method: "claude/user",
            payload: message,
          },
        });
      }

      const completedStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "item.completed",
        eventId: completedStamp.eventId,
        provider: PROVIDER,
        createdAt: completedStamp.createdAt,
        threadId: context.session.threadId,
        ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
        itemId: asRuntimeItemId(tool.itemId),
        payload: {
          itemType: tool.itemType,
          status: itemStatus,
          title: tool.title,
          ...(tool.detail ? { detail: tool.detail } : {}),
          data: toolData,
        },
        providerRefs: nativeProviderRefs(context, {
          providerItemId: tool.itemId,
        }),
        raw: {
          source: "claude.sdk.message",
          method: "claude/user",
          payload: message,
        },
      });

      if (
        !toolResult.isError &&
        applyClaudeTaskToolResult(context.claudeTasks, tool, toolUseResult)
      ) {
        yield* emitClaudeTaskPlanUpdated(context, {
          toolUseId: tool.itemId,
          rawMethod: "claude/user",
          rawPayload: message,
        });
      }

      if (!toolResult.isError && tool.toolName === "TaskStop") {
        const stoppedTaskId = readTaskStopTargetId(tool.input, toolUseResult);
        if (stoppedTaskId !== undefined && context.activeBackgroundTaskIds.has(stoppedTaskId)) {
          const title = context.activeBackgroundTaskDescriptions.get(stoppedTaskId);
          clearTrackedBackgroundTask(context, stoppedTaskId);
          const stoppedStamp = yield* makeEventStamp();
          yield* offerRuntimeEvent({
            eventId: stoppedStamp.eventId,
            provider: PROVIDER,
            createdAt: stoppedStamp.createdAt,
            threadId: context.session.threadId,
            ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
            providerRefs: nativeProviderRefs(context),
            raw: {
              source: "claude.sdk.message",
              method: "claude/user",
              payload: message,
            },
            type: "task.completed",
            payload: {
              taskId: RuntimeTaskId.make(stoppedTaskId),
              status: "stopped",
              ...(title ? { title } : {}),
            },
          });
        }
      }

      context.inFlightTools.delete(index);
    }

    for (const notification of parseClaudeTaskNotificationsFromUserMessage(message)) {
      if (!context.activeBackgroundTaskIds.has(notification.taskId)) {
        continue;
      }
      const status = notification.status?.toLowerCase();
      const terminalStatus =
        status === "completed" || status === "failed"
          ? status
          : status === "killed" || status === "stopped"
            ? "stopped"
            : notification.event !== undefined && isClaudeMonitorExpiryEvent(notification.event)
              ? "stopped"
              : undefined;
      if (terminalStatus !== undefined) {
        const title = context.activeBackgroundTaskDescriptions.get(notification.taskId);
        const summary = notification.event ?? notification.result ?? notification.summary;
        clearTrackedBackgroundTask(context, notification.taskId);
        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
          providerRefs: nativeProviderRefs(context),
          raw: {
            source: "claude.sdk.message",
            method: "claude/user",
            payload: message,
          },
          type: "task.completed",
          payload: {
            taskId: RuntimeTaskId.make(notification.taskId),
            status: terminalStatus,
            ...(title ? { title } : {}),
            ...(summary ? { summary } : {}),
          },
        });
        continue;
      }
      if (context.activeMonitorTaskIds.has(notification.taskId) && notification.event) {
        const description =
          context.activeBackgroundTaskDescriptions.get(notification.taskId) ??
          notification.summary ??
          "Monitor";
        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
          providerRefs: nativeProviderRefs(context),
          raw: {
            source: "claude.sdk.message",
            method: "claude/user",
            payload: message,
          },
          type: "task.progress",
          payload: {
            taskId: RuntimeTaskId.make(notification.taskId),
            description,
            summary: notification.event,
          },
        });
      }
    }
  });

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

  /**
   * Reconciles Claude's full live-task roster (`background_tasks_changed`) so a
   * missed `task_updated` or `task_notification` cannot leave a task stuck open.
   */
  const reconcileBackgroundTasksRoster = Effect.fn("reconcileBackgroundTasksRoster")(function* (
    context: ClaudeSessionContext,
    message: Extract<SDKMessage, { type: "system" }>,
    raw: {
      readonly source: "claude.sdk.message";
      readonly method: string;
      readonly messageType: string;
      readonly payload: SDKMessage;
    },
  ) {
    const rawTasks = (message as { readonly tasks?: unknown }).tasks;
    if (!Array.isArray(rawTasks)) {
      return;
    }
    const liveIds = new Set<string>();
    for (const entry of rawTasks) {
      if (!entry || typeof entry !== "object") continue;
      const taskId = (entry as { readonly task_id?: unknown }).task_id;
      if (typeof taskId === "string" && taskId.length > 0) {
        liveIds.add(taskId);
        context.seenInBackgroundTaskRoster.add(taskId);
      }
    }
    if (context.activeBackgroundTaskIds.size === 0) {
      return;
    }
    const nowMs = yield* Clock.currentTimeMillis;
    for (const taskId of Array.from(context.activeBackgroundTaskIds)) {
      if (liveIds.has(taskId)) continue;
      const seenInRoster = context.seenInBackgroundTaskRoster.has(taskId);
      const startedAtMs = context.activeBackgroundTaskStartedAtMs.get(taskId);
      const pastStartGrace =
        startedAtMs !== undefined && nowMs - startedAtMs >= BACKGROUND_TASK_ROSTER_GRACE_MS;
      if (!seenInRoster && !pastStartGrace) continue;
      const title = context.activeBackgroundTaskDescriptions.get(taskId);
      clearTrackedBackgroundTask(context, taskId);
      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
        providerRefs: nativeProviderRefs(context),
        raw,
        type: "task.completed",
        payload: {
          taskId: RuntimeTaskId.make(taskId),
          status: "stopped",
          ...(title ? { title } : {}),
        },
      });
    }
  });

  const handleSystemMessage = Effect.fn("handleSystemMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (message.type !== "system") {
      return;
    }

    const stamp = yield* makeEventStamp();
    const base = {
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
      providerRefs: nativeProviderRefs(context),
      raw: {
        source: "claude.sdk.message" as const,
        method: sdkNativeMethod(message),
        messageType: `${message.type}:${message.subtype}`,
        payload: message,
      },
    };

    if ((message.subtype as string) === "background_tasks_changed") {
      yield* reconcileBackgroundTasksRoster(context, message, base.raw);
      return;
    }

    if (IGNORED_WIRE_ONLY_SYSTEM_SUBTYPES.has(message.subtype as string)) {
      return;
    }

    switch (message.subtype) {
      case "init":
        yield* offerRuntimeEvent({
          ...base,
          type: "session.configured",
          payload: {
            config: message as Record<string, unknown>,
          },
        });
        return;
      case "status":
        yield* offerRuntimeEvent({
          ...base,
          type: "session.state.changed",
          payload: {
            state: message.status === "compacting" ? "waiting" : "running",
            reason: `status:${message.status ?? "active"}`,
            detail: message,
          },
        });
        return;
      case "compact_boundary":
        // Everything before this point is now a summary as far as the model is
        // concerned. Arm the reminder so the next prompt tells it the full
        // transcript is still queryable.
        context.pendingContextRecovery = "compaction";
        yield* emitThreadTokenUsage(
          context,
          compactBoundaryTokenUsageSnapshot(
            message as unknown as Record<string, unknown>,
            context.autoCompactionBaseWindow ?? context.lastKnownContextWindow,
            context.lastKnownTotalProcessedTokens,
          ),
          {
            rawMethod: "claude/system/compact_boundary",
            rawPayload: message,
          },
        );
        yield* offerRuntimeEvent({
          ...base,
          type: "thread.state.changed",
          payload: {
            state: "compacted",
            // Says why, when the adapter asked for this compaction itself.
            detail:
              context.compactionStep !== undefined
                ? { ...message, idleCompaction: context.compactionStep.reason }
                : message,
          },
        });
        return;
      case "hook_started":
        yield* offerRuntimeEvent({
          ...base,
          type: "hook.started",
          payload: {
            hookId: message.hook_id,
            hookName: message.hook_name,
            hookEvent: message.hook_event,
          },
        });
        return;
      case "hook_progress":
        yield* offerRuntimeEvent({
          ...base,
          type: "hook.progress",
          payload: {
            hookId: message.hook_id,
            output: message.output,
            stdout: message.stdout,
            stderr: message.stderr,
          },
        });
        return;
      case "hook_response":
        yield* offerRuntimeEvent({
          ...base,
          type: "hook.completed",
          payload: {
            hookId: message.hook_id,
            outcome: message.outcome,
            output: message.output,
            stdout: message.stdout,
            stderr: message.stderr,
            ...(typeof message.exit_code === "number" ? { exitCode: message.exit_code } : {}),
          },
        });
        return;
      case "task_started": {
        const startedAtMs = yield* Clock.currentTimeMillis;
        const resolvedTaskType =
          (message.tool_use_id && context.monitorToolUseIds.has(message.tool_use_id)) ||
          message.task_type === "local_monitor" ||
          message.task_type === "monitor_ws"
            ? "local_monitor"
            : message.task_type;
        context.activeBackgroundTaskIds.add(message.task_id);
        context.activeBackgroundTaskStartedAtMs.set(message.task_id, startedAtMs);
        if (message.description?.trim()) {
          context.activeBackgroundTaskDescriptions.set(message.task_id, message.description.trim());
        }
        if (resolvedTaskType === "local_monitor") {
          context.activeMonitorTaskIds.add(message.task_id);
        }
        if (resolvedTaskType === "local_agent") {
          context.subagentTasks.set(message.task_id, {
            toolUseId: message.tool_use_id,
            startedAtMs,
            reportsProgress: false,
            toolUses: 0,
          });
        }
        yield* offerRuntimeEvent({
          ...base,
          type: "task.started",
          payload: {
            taskId: RuntimeTaskId.make(message.task_id),
            description: message.description,
            ...(resolvedTaskType ? { taskType: resolvedTaskType } : {}),
          },
        });
        return;
      }
      // A task's usage is the subagent's own work, not this thread's context,
      // so it rides on the task row and never moves the context meter.
      case "task_progress": {
        const subagentTask = context.subagentTasks.get(message.task_id);
        if (subagentTask) subagentTask.reportsProgress = true;
        yield* offerRuntimeEvent({
          ...base,
          type: "task.progress",
          payload: {
            taskId: RuntimeTaskId.make(message.task_id),
            description: message.description,
            ...(message.summary ? { summary: message.summary } : {}),
            ...(message.usage ? { usage: message.usage } : {}),
            ...(message.last_tool_name ? { lastToolName: message.last_tool_name } : {}),
          },
        });
        return;
      }
      case "task_updated": {
        const patch = message.patch as Record<string, unknown>;
        const status = typeof patch.status === "string" ? patch.status : undefined;
        const patchError = typeof patch.error === "string" ? patch.error.trim() : "";
        const patchDescription =
          typeof patch.description === "string" ? patch.description.trim() : "";
        const terminalStatus =
          status === "completed" || status === "failed"
            ? status
            : status === "killed" || status === "stopped"
              ? "stopped"
              : typeof patch.end_time === "number" &&
                  status !== "pending" &&
                  status !== "running" &&
                  status !== "paused"
                ? patchError.length > 0
                  ? "failed"
                  : "completed"
                : undefined;
        if (terminalStatus === undefined) return;
        clearTrackedBackgroundTask(context, message.task_id);
        yield* offerRuntimeEvent({
          ...base,
          type: "task.completed",
          payload: {
            taskId: RuntimeTaskId.make(message.task_id),
            status: terminalStatus,
            ...(patchDescription.length > 0 ? { title: patchDescription } : {}),
            ...(patchError.length > 0 ? { summary: patchError } : {}),
          },
        });
        return;
      }
      case "task_notification":
        clearTrackedBackgroundTask(context, message.task_id);
        yield* offerRuntimeEvent({
          ...base,
          type: "task.completed",
          payload: {
            taskId: RuntimeTaskId.make(message.task_id),
            status: message.status,
            ...(message.summary ? { summary: message.summary, outputFormat: "markdown" } : {}),
            ...(message.usage ? { usage: message.usage } : {}),
          },
        });
        return;
      case "files_persisted":
        yield* offerRuntimeEvent({
          ...base,
          type: "files.persisted",
          payload: {
            files: Array.isArray(message.files)
              ? message.files.map((file: { filename: string; file_id: string }) => ({
                  filename: file.filename,
                  fileId: file.file_id,
                }))
              : [],
            ...(Array.isArray(message.failed)
              ? {
                  failed: message.failed.map((entry: { filename: string; error: string }) => ({
                    filename: entry.filename,
                    error: entry.error,
                  })),
                }
              : {}),
          },
        });
        return;
      case "thinking_tokens":
        return;
      case "api_retry":
        // Transport-level retry heartbeat. Surfacing each attempt as a
        // warning row spammed the work log (10 rows during a 502 storm);
        // the terminal result/error path reports the actual failure. Keep
        // the session visibly alive instead.
        if (isRetryableUpstreamStatus(message.error_status)) {
          context.lastOverloadRetry = {
            attempt: message.attempt,
            maxRetries: message.max_retries,
          };
        }
        yield* offerRuntimeEvent({
          ...base,
          type: "session.state.changed",
          payload: {
            state: "running",
            reason: isRetryableUpstreamStatus(message.error_status)
              ? providerOverloadRetryReason({
                  attempt: message.attempt,
                  maxAttempts: message.max_retries,
                  delayMs: message.retry_delay_ms,
                })
              : `api_retry:${message.attempt}/${message.max_retries}`,
            detail: message,
          },
        });
        return;
      case "session_state_changed":
        // Authoritative turn-over signal from the CLI. A trailing `idle` after
        // a failed turn (or background task failure after a usage limit) must
        // not overwrite the paused error state back to `ready` and erase
        // `lastError`.
        if (
          message.state === "idle" &&
          context.turnState === undefined &&
          context.session.status === "error"
        ) {
          return;
        }
        context.session = {
          ...context.session,
          status: message.state === "idle" ? "ready" : "running",
          updatedAt: yield* nowIso,
        };
        yield* offerRuntimeEvent({
          ...base,
          type: "session.state.changed",
          payload: {
            state:
              message.state === "running"
                ? "running"
                : message.state === "requires_action"
                  ? "waiting"
                  : "ready",
            reason: `session_state:${message.state}`,
          },
        });
        return;
      case "notification":
        // User-facing CLI notification (e.g. context-limit warnings). Only
        // high-priority ones warrant a work-log row.
        if (message.priority === "high" || message.priority === "immediate") {
          // The CLI's text points at a terminal shortcut. A Stop hook here is
          // the project check (or one of the person's own hooks) refusing the
          // finish, and Claude carries on with its output.
          yield* emitRuntimeWarning(
            context,
            message.key === "stop-hook-error" ? PROJECT_CHECK_FAILED_WORKLOG_SUMMARY : message.text,
            message,
          );
        }
        return;
      // Inner protocol/UX details with no T3 surface today — consumed
      // deliberately so they don't masquerade as unknown-subtype warnings.
      case "model_refusal_fallback":
      case "local_command_output":
      case "plugin_install":
      case "commands_changed":
      case "memory_recall":
      case "elicitation_complete":
        return;
      case "permission_denied":
        yield* offerRuntimeEvent({
          ...base,
          type: "tool.denied",
          payload: {
            toolName: message.tool_name,
            ...(message.tool_use_id ? { toolUseId: message.tool_use_id } : {}),
            ...(message.decision_reason ? { reason: message.decision_reason } : {}),
            ...(message.agent_id ? { agentId: message.agent_id } : {}),
          },
        });
        return;
      case "mirror_error":
        yield* emitRuntimeError(
          context,
          `Claude workspace mirror error: ${message.error}`,
          message,
        );
        return;
      default: {
        // Exhaustiveness guard: every subtype in the SDK's typed union is
        // handled above, so `message` narrows to never here — a new SDK
        // release adding a subtype fails this typecheck. Undeclared wire-only
        // subtypes still arrive at runtime and are only logged.
        message satisfies never;
        const subtype = Option.getOrElse(decodeUnknownSubtype(message), () => ({
          subtype: "unknown",
        })).subtype;
        yield* logUnknownSdkMessage(`Claude system message '${subtype}'`, message);
        return;
      }
    }
  });

  const handleSdkTelemetryMessage = Effect.fn("handleSdkTelemetryMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    const stamp = yield* makeEventStamp();
    const base = {
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
      providerRefs: nativeProviderRefs(context),
      raw: {
        source: "claude.sdk.message" as const,
        method: sdkNativeMethod(message),
        messageType: message.type,
        payload: message,
      },
    };

    if (message.type === "tool_progress") {
      yield* offerRuntimeEvent({
        ...base,
        type: "tool.progress",
        payload: {
          toolUseId: message.tool_use_id,
          toolName: message.tool_name,
          elapsedSeconds: message.elapsed_time_seconds,
          ...(message.task_id ? { summary: `task:${message.task_id}` } : {}),
        },
      });
      return;
    }

    if (message.type === "tool_use_summary") {
      yield* offerRuntimeEvent({
        ...base,
        type: "tool.summary",
        payload: {
          summary: message.summary,
          ...(message.preceding_tool_use_ids.length > 0
            ? {
                precedingToolUseIds: message.preceding_tool_use_ids,
              }
            : {}),
        },
      });
      return;
    }

    if (message.type === "auth_status") {
      yield* offerRuntimeEvent({
        ...base,
        type: "auth.status",
        payload: {
          isAuthenticating: message.isAuthenticating,
          output: message.output,
          ...(message.error ? { error: message.error } : {}),
        },
      });
      return;
    }

    if (message.type === "rate_limit_event") {
      yield* offerRuntimeEvent({
        ...base,
        type: "account.rate-limits.updated",
        payload: {
          rateLimits: message,
        },
      });
      return;
    }
  });

  const handleSdkMessage = Effect.fn("handleSdkMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    context.session = { ...context.session, updatedAt: yield* nowIso };
    yield* logNativeSdkMessage(context, message);
    yield* ensureThreadId(context, message);

    const compactionStep = context.compactionStep;
    if (
      compactionStep !== undefined &&
      (yield* handleCompactionStepMessage(context, compactionStep, message))
    ) {
      return;
    }

    switch (message.type) {
      case "stream_event":
        yield* handleStreamEvent(context, message);
        return;
      case "user":
        yield* handleUserMessage(context, message);
        return;
      case "assistant":
        yield* handleAssistantMessage(context, message);
        return;
      case "result":
        yield* handleResultMessage(context, message);
        return;
      case "system":
        yield* handleSystemMessage(context, message);
        return;
      case "tool_progress":
      case "tool_use_summary":
      case "auth_status":
      case "rate_limit_event":
        yield* handleSdkTelemetryMessage(context, message);
        return;
      // Composer prompt suggestions have no T3 surface; consumed deliberately.
      case "prompt_suggestion":
        return;
      default: {
        // Exhaustiveness guard (see handleSystemMessage): new SDK top-level
        // message types fail typecheck here instead of warning at runtime.
        message satisfies never;
        const messageType = Option.getOrElse(decodeUnknownMessageType(message), () => ({
          type: "unknown",
        })).type;
        yield* logUnknownSdkMessage(`Claude SDK message '${messageType}'`, message);
        return;
      }
    }
  });

  const runSdkStream = (
    context: ClaudeSessionContext,
  ): Effect.Effect<void, ProviderAdapterProcessError> =>
    Stream.fromAsyncIterable(
      context.query,
      (cause) =>
        new ProviderAdapterProcessError({
          provider: PROVIDER,
          threadId: context.session.threadId,
          detail: "Claude runtime stream failed.",
          cause,
        }),
    ).pipe(
      Stream.takeWhile(() => !context.stopped),
      Stream.runForEach((message) =>
        handleSdkMessage(context, message).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapterProcessError({
                provider: PROVIDER,
                threadId: context.session.threadId,
                detail: "Failed to process Claude runtime event.",
                cause,
              }),
          ),
        ),
      ),
    );

  return {
    handleSdkMessage,
    runSdkStream,
  };
}

export type ClaudeStreamEventHandlers = ReturnType<typeof makeClaudeStreamEventHandlers>;
