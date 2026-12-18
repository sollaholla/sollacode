import { type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { RuntimeTaskId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import {
  applyClaudeTaskToolResult,
  readClaudeToolUseResult,
} from "../../ClaudeToolClassification.ts";
import {
  asCanonicalTurnId,
  asRuntimeItemId,
  isClaudeMonitorExpiryEvent,
  nativeProviderRefs,
  parseClaudeTaskNotificationsFromUserMessage,
  readTaskStopTargetId,
  toolResultBlocksFromUserMessage,
  toolResultStreamKind,
} from "../messageHelpers.ts";
import type { ClaudeAdapterRuntime } from "../sessionRuntime.ts";
import { clearTrackedBackgroundTask, type ClaudeSessionContext, PROVIDER } from "../types.ts";

export function makeUserMessageHandler(runtime: ClaudeAdapterRuntime) {
  const { makeEventStamp, offerRuntimeEvent, emitClaudeTaskPlanUpdated } = runtime;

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

  return { handleUserMessage };
}
