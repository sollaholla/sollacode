import { type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { RuntimeTaskId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { PROJECT_CHECK_FAILED_WORKLOG_SUMMARY } from "../../../projectCheckHook.ts";
import {
  isRetryableUpstreamStatus,
  providerOverloadRetryReason,
} from "../../../providerOverloadRetry.ts";
import { compactBoundaryTokenUsageSnapshot } from "../../ClaudeTokenUsage.ts";
import {
  asCanonicalTurnId,
  decodeUnknownSubtype,
  IGNORED_WIRE_ONLY_SYSTEM_SUBTYPES,
  nativeProviderRefs,
  sdkNativeMethod,
} from "../messageHelpers.ts";
import type { ClaudeAdapterRuntime } from "../sessionRuntime.ts";
import {
  BACKGROUND_TASK_ROSTER_GRACE_MS,
  clearTrackedBackgroundTask,
  type ClaudeSessionContext,
  PROVIDER,
} from "../types.ts";

export function makeSystemTelemetryHandlers(runtime: ClaudeAdapterRuntime) {
  const {
    nowIso,
    makeEventStamp,
    offerRuntimeEvent,
    logUnknownSdkMessage,
    emitRuntimeError,
    emitRuntimeWarning,
    emitThreadTokenUsage,
  } = runtime;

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

  return {
    handleSystemMessage,
    handleSdkTelemetryMessage,
  };
}
