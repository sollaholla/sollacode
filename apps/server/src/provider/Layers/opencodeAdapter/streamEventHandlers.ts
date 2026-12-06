/**
 * SDK event stream subscription, parent/subagent event translation, text delta
 * emission, empty-step stall protection, and todo-plan tracking for the
 * OpenCode provider adapter.
 *
 * @module opencodeAdapter/streamEventHandlers
 */
import type { Part } from "@opencode-ai/sdk/v2";
import { type ProviderRuntimeEvent, RuntimeTaskId, type TurnId } from "@t3tools/contracts";
import { normalizeOpenCodeToolPayload } from "@t3tools/shared/toolActivity";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  OpenCodeRuntimeError,
  openCodeQuestionId,
  openCodeRuntimeErrorDetail,
  runOpenCodeSdk,
} from "../../opencodeRuntime.ts";
import { openCodeTokenUsage } from "../../opencodeUsage.ts";
import {
  providerOverloadExhaustedMessage,
  providerOverloadRetryReason,
} from "../../providerOverloadRetry.ts";
import { isTodoWriteTool, planStepsFromTodoInput } from "../../todoPlanSteps.ts";
import {
  appendTurnItem,
  childSessionIdFromToolPart,
  detailFromToolPart,
  EMPTY_STEP_FAILURE_THRESHOLD,
  isEmptyAssistantStep,
  isMessageAbortedError,
  isoFromEpochMs,
  isOpenCodeRetryableUpstreamError,
  isSubagentTaskTool,
  mapPermissionDecision,
  mapPermissionToRequestType,
  mergeOpenCodeAssistantText,
  messageRoleForPart,
  normalizeQuestionRequest,
  openCodeBillingRefusalMessage,
  openCodeEventSessionId,
  openCodeEventSessionTitle,
  openCodeOverloadRetryReason,
  type OpenCodeAssistantInfo,
  type OpenCodeSessionContext,
  type OpenCodeSubscribedEvent,
  type OpenCodeToolPart,
  PROVIDER,
  resolveTextStreamKind,
  sessionErrorMessage,
  subagentSummary,
  taskTitleFromToolPart,
  textFromPart,
  toolStateCreatedAt,
  toToolLifecycleItemType,
  trimText,
} from "./messageHelpers.ts";
import { nowIso, type OpenCodeAdapterRuntime, updateProviderSession } from "./sessionRuntime.ts";

export function makeOpenCodeStreamEventHandlers(runtime: OpenCodeAdapterRuntime) {
  const { buildEventBase, emit, emitSessionUsage, emitUnexpectedExit, writeNativeEventBestEffort } =
    runtime;

  /** Emit content.delta and item.completed events for an assistant text part. */
  const emitAssistantTextDelta = Effect.fn("emitAssistantTextDelta")(function* (
    context: OpenCodeSessionContext,
    part: Part,
    turnId: TurnId | undefined,
    raw: unknown,
  ) {
    const text = textFromPart(part);
    if (text === undefined) {
      return;
    }
    const previousText = context.emittedTextByPartId.get(part.id);
    const { latestText, deltaToEmit } = mergeOpenCodeAssistantText(previousText, text);
    context.emittedTextByPartId.set(part.id, latestText);
    if (latestText !== text) {
      context.partById.set(
        part.id,
        (part.type === "text" || part.type === "reasoning"
          ? { ...part, text: latestText }
          : part) satisfies Part,
      );
    }
    if (deltaToEmit.length > 0) {
      yield* emit({
        ...(yield* buildEventBase({
          threadId: context.session.threadId,
          turnId,
          itemId: part.id,
          createdAt:
            (part.type === "text" || part.type === "reasoning") && part.time !== undefined
              ? isoFromEpochMs(part.time.start)
              : undefined,
          raw,
        })),
        type: "content.delta",
        payload: {
          streamKind: resolveTextStreamKind(part),
          delta: deltaToEmit,
        },
      });
    }

    if (
      part.type === "text" &&
      part.time?.end !== undefined &&
      !context.completedAssistantPartIds.has(part.id)
    ) {
      context.completedAssistantPartIds.add(part.id);
      yield* emit({
        ...(yield* buildEventBase({
          threadId: context.session.threadId,
          turnId,
          itemId: part.id,
          createdAt: isoFromEpochMs(part.time.end),
          raw,
        })),
        type: "item.completed",
        payload: {
          itemType: "assistant_message",
          status: "completed",
          title: "Assistant message",
          ...(latestText.length > 0 ? { detail: latestText } : {}),
        },
      });
    }
  });

  const emitOverloadRetryHeartbeat = Effect.fn("emitOverloadRetryHeartbeat")(function* (
    context: OpenCodeSessionContext,
    status: { readonly attempt: number; readonly next?: number | undefined },
    raw: unknown,
  ) {
    // OpenCode retries upstream failures itself and heartbeats one of
    // these per attempt. As a warning row each attempt stacked another
    // "Error from provider … Upstream request failed" entry in the
    // work log; as a retry heartbeat ingestion collapses them into one
    // durable marker, and the failure only becomes visible if OpenCode
    // gives up (session.error).
    const nowMs = yield* Clock.currentTimeMillis;
    const delayMs =
      typeof status.next === "number" && Number.isFinite(status.next)
        ? Math.max(0, status.next - nowMs)
        : undefined;
    yield* emit({
      ...(yield* buildEventBase({
        threadId: context.session.threadId,
        turnId: context.activeTurnId,
        raw,
      })),
      type: "session.state.changed",
      payload: {
        state: "running",
        reason: providerOverloadRetryReason({
          attempt: status.attempt,
          ...(delayMs === undefined ? {} : { delayMs }),
        }),
        detail: status,
      },
    });
  });

  /**
   * Count empty completed steps per OpenCode session and, at the threshold,
   * stop that session. For the parent that fails the turn visibly (the
   * user's rule: stay quiet through transient failures, show the fifteenth);
   * for a subagent child it aborts only the child, so the parent's `task`
   * tool returns an error the model can act on instead of blocking the turn.
   */
  const trackEmptyAssistantStep = Effect.fn("trackEmptyAssistantStep")(function* (
    context: OpenCodeSessionContext,
    sessionId: string,
    info: OpenCodeAssistantInfo,
    raw: unknown,
  ) {
    if (info.time?.completed === undefined || context.countedEmptyStepMessageIds.has(info.id)) {
      return;
    }
    if (!isEmptyAssistantStep(context, info)) {
      context.consecutiveEmptyStepsBySession.set(sessionId, 0);
      return;
    }
    context.countedEmptyStepMessageIds.add(info.id);
    const count = (context.consecutiveEmptyStepsBySession.get(sessionId) ?? 0) + 1;
    context.consecutiveEmptyStepsBySession.set(sessionId, count);
    if (count < EMPTY_STEP_FAILURE_THRESHOLD) {
      return;
    }
    context.consecutiveEmptyStepsBySession.set(sessionId, 0);
    const model = `${info.providerID}/${info.modelID}`;
    const message = `OpenCode's model (${model}) returned ${count} empty responses in a row; its upstream endpoint is not answering. Resume to try again.`;
    const abortSession = runOpenCodeSdk("session.abort", () =>
      context.client.session.abort({ sessionID: sessionId }),
    ).pipe(Effect.catchCause(() => Effect.void));

    if (sessionId !== context.openCodeSessionId) {
      const taskId = context.childSessionTaskIds.get(sessionId);
      if (taskId !== undefined) {
        yield* emit({
          ...(yield* buildEventBase({
            threadId: context.session.threadId,
            turnId: context.activeTurnId,
            raw,
          })),
          type: "task.progress",
          payload: {
            taskId,
            ...(context.childTaskTitleById.has(sessionId)
              ? { title: context.childTaskTitleById.get(sessionId)! }
              : {}),
            description: "Subagent stalled on empty responses; stopping it",
            summary: message,
          },
        });
      }
      yield* abortSession;
      return;
    }

    const turnId = context.activeTurnId;
    if (turnId === undefined) {
      yield* abortSession;
      return;
    }
    // Mark the turn as ours to abort so the MessageAbortedError OpenCode
    // answers with is not reported a second time.
    context.interruptedTurnId = turnId;
    context.activeTurnId = undefined;
    yield* updateProviderSession(
      context,
      { status: "error", lastError: message },
      { clearActiveTurnId: true },
    );
    yield* emit({
      ...(yield* buildEventBase({ threadId: context.session.threadId, turnId, raw })),
      type: "turn.completed",
      payload: { state: "failed", errorMessage: message, failureKind: "retryable-upstream" },
    });
    yield* emit({
      ...(yield* buildEventBase({ threadId: context.session.threadId, turnId, raw })),
      type: "runtime.error",
      payload: {
        message,
        class: "provider_error",
        failureKind: "retryable-upstream",
        detail: { emptySteps: count, model, sessionId },
      },
    });
    yield* abortSession;
  });

  /** First sighting of a subagent session: open its task row once. */
  const registerSubagentSession = Effect.fn("registerSubagentSession")(function* (
    context: OpenCodeSessionContext,
    childSessionId: string,
    input: {
      readonly title: string | undefined;
      readonly itemId?: string | undefined;
      readonly createdAt?: string | undefined;
      readonly raw: unknown;
    },
  ) {
    if (input.title) {
      context.childTaskTitleById.set(childSessionId, input.title);
    }
    if (context.childSessionTaskIds.has(childSessionId)) {
      return context.childSessionTaskIds.get(childSessionId)!;
    }
    const taskId = RuntimeTaskId.make(childSessionId);
    context.childSessionTaskIds.set(childSessionId, taskId);
    const title = context.childTaskTitleById.get(childSessionId);
    yield* emit({
      ...(yield* buildEventBase({
        threadId: context.session.threadId,
        turnId: context.activeTurnId,
        itemId: input.itemId,
        createdAt: input.createdAt,
        raw: input.raw,
      })),
      type: "task.started",
      payload: {
        taskId,
        taskType: "subagent",
        ...(title ? { description: title } : {}),
      },
    });
    return taskId;
  });

  /**
   * The parent's `task` tool part carries the child session id from the
   * moment it runs, and its completion is the subagent's outcome.
   */
  const trackSubagentTaskFromToolPart = Effect.fn("trackSubagentTaskFromToolPart")(function* (
    context: OpenCodeSessionContext,
    part: OpenCodeToolPart,
    raw: unknown,
  ) {
    const childSessionId = childSessionIdFromToolPart(part);
    if (!childSessionId) {
      return;
    }
    const taskId = yield* registerSubagentSession(context, childSessionId, {
      title: taskTitleFromToolPart(part),
      itemId: part.callID,
      createdAt: toolStateCreatedAt(part),
      raw,
    });
    if (part.state.status !== "completed" && part.state.status !== "error") {
      return;
    }
    context.childSessionTaskIds.delete(childSessionId);
    const title = context.childTaskTitleById.get(childSessionId);
    context.childTaskTitleById.delete(childSessionId);
    const rawDetail = trimText(detailFromToolPart(part));
    const summary = subagentSummary(rawDetail);
    // OpenCode reports our own abort of the parent as "Task cancelled" on
    // the tool part: that is a stop, not a subagent failure.
    const stopped = part.state.status === "error" && /cancel|abort/i.test(part.state.error ?? "");
    yield* emit({
      ...(yield* buildEventBase({
        threadId: context.session.threadId,
        turnId: context.activeTurnId,
        itemId: part.callID,
        createdAt: toolStateCreatedAt(part),
        raw,
      })),
      type: "task.completed",
      payload: {
        taskId,
        status: part.state.status === "completed" ? "completed" : stopped ? "stopped" : "failed",
        ...(title ? { title } : {}),
        ...(summary ? { summary } : {}),
        ...(rawDetail && rawDetail !== summary
          ? { output: rawDetail, outputFormat: "markdown" as const }
          : {}),
      },
    });
  });

  /** OpenCode's `todowrite` is Claude's TodoWrite: it feeds the Plan tab. */
  const emitTodoPlanFromToolPart = Effect.fn("emitTodoPlanFromToolPart")(function* (
    context: OpenCodeSessionContext,
    turnId: TurnId | undefined,
    part: OpenCodeToolPart,
    raw: unknown,
  ) {
    // The input is complete once the call runs; emitting again on
    // completion would only duplicate the same plan.
    if (part.state.status === "pending" || context.emittedTodoPlanCallIds.has(part.callID)) {
      return;
    }
    const plan = planStepsFromTodoInput("input" in part.state ? part.state.input : undefined);
    if (!plan) {
      return;
    }
    context.emittedTodoPlanCallIds.add(part.callID);
    yield* emit({
      ...(yield* buildEventBase({
        threadId: context.session.threadId,
        turnId,
        raw,
      })),
      type: "turn.plan.updated",
      payload: { plan },
    });
  });

  /**
   * Events from a subagent session ride the parent turn's task lifecycle:
   * each tool call updates the one live task row, and upstream retries feed
   * the same heartbeat the parent's own retries do.
   */
  const handleChildSessionEvent = Effect.fn("handleChildSessionEvent")(function* (
    context: OpenCodeSessionContext,
    childSessionId: string,
    taskId: RuntimeTaskId,
    event: OpenCodeSubscribedEvent,
  ) {
    const title = context.childTaskTitleById.get(childSessionId);
    switch (event.type) {
      case "message.updated": {
        if (event.properties.info.role === "assistant") {
          yield* trackEmptyAssistantStep(context, childSessionId, event.properties.info, event);
        }
        break;
      }

      case "message.part.updated": {
        const part = event.properties.part;
        // Kept so the empty-step check can see whether a child message had content.
        context.partById.set(part.id, part);
        if (part.type !== "tool" || part.state.status === "pending") {
          break;
        }
        const verb =
          part.state.status === "running"
            ? "Running"
            : part.state.status === "error"
              ? "Failed"
              : "Ran";
        const summary =
          part.state.status === "running"
            ? trimText(part.state.title)
            : part.state.status === "error"
              ? subagentSummary(part.state.error)
              : undefined;
        yield* emit({
          ...(yield* buildEventBase({
            threadId: context.session.threadId,
            turnId: context.activeTurnId,
            itemId: part.callID,
            createdAt: toolStateCreatedAt(part),
            raw: event,
          })),
          type: "task.progress",
          payload: {
            taskId,
            ...(title ? { title } : {}),
            description: `${verb} ${part.tool}`,
            lastToolName: part.tool,
            ...(summary ? { summary } : {}),
          },
        });
        break;
      }

      case "session.status": {
        if (event.properties.status.type === "retry") {
          yield* emitOverloadRetryHeartbeat(context, event.properties.status, event);
        }
        break;
      }

      case "session.error": {
        if (isMessageAbortedError(event.properties.error)) {
          break;
        }
        // OpenCode gave up inside the subagent. The parent's task tool part
        // reports the outcome; this keeps the reason on the live row.
        const summary = subagentSummary(sessionErrorMessage(event.properties.error));
        yield* emit({
          ...(yield* buildEventBase({
            threadId: context.session.threadId,
            turnId: context.activeTurnId,
            raw: event,
          })),
          type: "task.progress",
          payload: {
            taskId,
            ...(title ? { title } : {}),
            description: "Subagent provider error",
            ...(summary ? { summary } : {}),
          },
        });
        break;
      }

      default:
        break;
    }
  });

  const handleSubscribedEvent = Effect.fn("handleSubscribedEvent")(function* (
    context: OpenCodeSessionContext,
    event: OpenCodeSubscribedEvent,
  ) {
    const payloadSessionId = openCodeEventSessionId(event);
    if (payloadSessionId !== context.openCodeSessionId) {
      if (payloadSessionId === undefined) {
        return;
      }
      const childTaskId = context.childSessionTaskIds.get(payloadSessionId);
      if (childTaskId === undefined) {
        // A session OpenCode parents to ours is a subagent it just spawned;
        // it can announce itself before the parent's `task` part carries its id.
        if (
          event.type === "session.updated" &&
          event.properties.info.parentID === context.openCodeSessionId
        ) {
          yield* registerSubagentSession(context, payloadSessionId, {
            title: trimText(event.properties.info.title),
            raw: event,
          });
        }
        return;
      }
      yield* writeNativeEventBestEffort(context.session.threadId, {
        observedAt: yield* nowIso,
        event: {
          provider: PROVIDER,
          threadId: context.session.threadId,
          providerThreadId: context.openCodeSessionId,
          subagentSessionId: payloadSessionId,
          type: event.type,
          ...(context.activeTurnId ? { turnId: context.activeTurnId } : {}),
          payload: event,
        },
      });
      yield* handleChildSessionEvent(context, payloadSessionId, childTaskId, event);
      return;
    }

    const turnId = context.activeTurnId;
    yield* writeNativeEventBestEffort(context.session.threadId, {
      observedAt: yield* nowIso,
      event: {
        provider: PROVIDER,
        threadId: context.session.threadId,
        providerThreadId: context.openCodeSessionId,
        type: event.type,
        ...(turnId ? { turnId } : {}),
        payload: event,
      },
    });

    switch (event.type) {
      case "session.updated": {
        yield* emitSessionUsage(context, event.properties.info);
        const title = openCodeEventSessionTitle(event);
        if (title) {
          yield* emit({
            ...(yield* buildEventBase({
              threadId: context.session.threadId,
              raw: event,
            })),
            type: "thread.metadata.updated",
            payload: {
              name: title,
              metadata: {
                sessionID: context.openCodeSessionId,
              },
            },
          });
        }
        break;
      }

      case "message.updated": {
        context.messageRoleById.set(event.properties.info.id, event.properties.info.role);
        if (event.properties.info.role === "assistant") {
          const info = event.properties.info;
          const completedAt = info.time?.completed;
          const usage = openCodeTokenUsage(info.tokens);
          if (usage && completedAt !== undefined && Number.isFinite(completedAt)) {
            const previous = context.lastUsageMessage;
            const signature = [
              usage.usedTokens,
              usage.inputTokens,
              usage.cachedInputTokens,
              usage.outputTokens,
              usage.reasoningOutputTokens,
            ].join(":");
            if (
              !previous ||
              (completedAt >= previous.completedAt &&
                (info.id !== previous.id || signature !== previous.signature))
            ) {
              context.lastUsageMessage = { id: info.id, completedAt, signature };
              yield* emit({
                ...(yield* buildEventBase({
                  threadId: context.session.threadId,
                  turnId,
                  raw: event,
                })),
                type: "thread.token-usage.updated",
                payload: { usage },
              });
            }
          }
          for (const part of context.partById.values()) {
            if (part.messageID !== event.properties.info.id) {
              continue;
            }
            yield* emitAssistantTextDelta(context, part, turnId, event);
          }
          yield* trackEmptyAssistantStep(
            context,
            context.openCodeSessionId,
            event.properties.info,
            event,
          );
        }
        break;
      }

      case "message.removed": {
        context.messageRoleById.delete(event.properties.messageID);
        break;
      }

      case "message.part.delta": {
        const existingPart = context.partById.get(event.properties.partID);
        if (
          !existingPart ||
          (existingPart.type !== "text" && existingPart.type !== "reasoning") ||
          event.properties.field !== "text" ||
          event.properties.messageID !== existingPart.messageID ||
          context.completedAssistantPartIds.has(existingPart.id)
        ) {
          break;
        }
        const role = messageRoleForPart(context, existingPart);
        if (role === "user" || event.properties.delta.length === 0) {
          break;
        }
        // Preserve text while message metadata is in flight. Publish only
        // after message.updated identifies this as an assistant message.
        const nextPart = {
          ...existingPart,
          text: existingPart.text + event.properties.delta,
        };
        context.partById.set(existingPart.id, nextPart);
        if (role === "assistant") {
          yield* emitAssistantTextDelta(context, nextPart, turnId, event);
        }
        break;
      }

      case "message.part.updated": {
        const part = event.properties.part;
        const previousPart = context.partById.get(part.id);
        if (
          previousPart?.type === "tool" &&
          (previousPart.state.status === "completed" || previousPart.state.status === "error")
        ) {
          // Terminal tool snapshots can be replayed after a reconnect.
          // They must neither duplicate completion nor reopen the tool.
          break;
        }
        context.partById.set(part.id, part);
        const messageRole = messageRoleForPart(context, part);

        if (messageRole === "assistant") {
          yield* emitAssistantTextDelta(context, part, turnId, event);
        }

        if (part.type === "tool") {
          const itemType = toToolLifecycleItemType(part.tool);
          const title =
            part.state.status === "running" ? (part.state.title ?? part.tool) : part.tool;
          const detail = detailFromToolPart(part);
          const payload = normalizeOpenCodeToolPayload({
            itemType,
            ...(part.state.status === "error"
              ? { status: "failed" as const }
              : part.state.status === "completed"
                ? { status: "completed" as const }
                : { status: "inProgress" as const }),
            ...(title ? { title } : {}),
            ...(detail ? { detail } : {}),
            data: {
              toolCallId: part.callID,
              tool: part.tool,
              state: part.state,
            },
          });
          const runtimeEvent: ProviderRuntimeEvent = {
            ...(yield* buildEventBase({
              threadId: context.session.threadId,
              turnId,
              itemId: part.callID,
              createdAt: toolStateCreatedAt(part),
              raw: event,
            })),
            type:
              part.state.status === "pending"
                ? "item.started"
                : part.state.status === "completed" || part.state.status === "error"
                  ? "item.completed"
                  : "item.updated",
            payload,
          };
          appendTurnItem(context, turnId, part);
          yield* emit(runtimeEvent);
          if (isSubagentTaskTool(part.tool)) {
            yield* trackSubagentTaskFromToolPart(context, part, event);
          }
          if (isTodoWriteTool(part.tool)) {
            yield* emitTodoPlanFromToolPart(context, turnId, part, event);
          }
        }
        break;
      }

      case "permission.asked": {
        context.pendingPermissions.set(event.properties.id, event.properties);
        yield* emit({
          ...(yield* buildEventBase({
            threadId: context.session.threadId,
            turnId,
            requestId: event.properties.id,
            raw: event,
          })),
          type: "request.opened",
          payload: {
            requestType: mapPermissionToRequestType(event.properties.permission),
            detail:
              event.properties.patterns.length > 0
                ? event.properties.patterns.join("\n")
                : event.properties.permission,
            args: event.properties.metadata,
          },
        });
        break;
      }

      case "permission.replied": {
        context.pendingPermissions.delete(event.properties.requestID);
        yield* emit({
          ...(yield* buildEventBase({
            threadId: context.session.threadId,
            turnId,
            requestId: event.properties.requestID,
            raw: event,
          })),
          type: "request.resolved",
          payload: {
            requestType: "unknown",
            decision: mapPermissionDecision(event.properties.reply),
          },
        });
        break;
      }

      case "question.asked": {
        context.pendingQuestions.set(event.properties.id, event.properties);
        yield* emit({
          ...(yield* buildEventBase({
            threadId: context.session.threadId,
            turnId,
            requestId: event.properties.id,
            raw: event,
          })),
          type: "user-input.requested",
          payload: {
            questions: normalizeQuestionRequest(event.properties),
          },
        });
        break;
      }

      case "question.replied": {
        const request = context.pendingQuestions.get(event.properties.requestID);
        context.pendingQuestions.delete(event.properties.requestID);
        const answers = Object.fromEntries(
          (request?.questions ?? []).map((question, index) => [
            openCodeQuestionId(index, question),
            event.properties.answers[index]?.join(", ") ?? "",
          ]),
        );
        yield* emit({
          ...(yield* buildEventBase({
            threadId: context.session.threadId,
            turnId,
            requestId: event.properties.requestID,
            raw: event,
          })),
          type: "user-input.resolved",
          payload: { answers },
        });
        break;
      }

      case "question.rejected": {
        context.pendingQuestions.delete(event.properties.requestID);
        yield* emit({
          ...(yield* buildEventBase({
            threadId: context.session.threadId,
            turnId,
            requestId: event.properties.requestID,
            raw: event,
          })),
          type: "user-input.resolved",
          payload: { answers: {} },
        });
        break;
      }

      case "session.next.retried": {
        const reason = openCodeOverloadRetryReason(event.properties);
        if (!reason) {
          break;
        }
        yield* emit({
          ...(yield* buildEventBase({
            threadId: context.session.threadId,
            turnId,
            raw: event,
          })),
          type: "session.state.changed",
          payload: {
            state: "running",
            reason,
            detail: event.properties,
          },
        });
        break;
      }

      case "session.status": {
        if (event.properties.status.type === "busy") {
          yield* updateProviderSession(context, {
            status: "running",
            activeTurnId: turnId,
          });
        }

        if (event.properties.status.type === "retry") {
          yield* emitOverloadRetryHeartbeat(context, event.properties.status, event);
          break;
        }

        if (event.properties.status.type === "idle" && turnId) {
          const interrupted =
            context.interruptedTurnId === turnId || context.interruptingTurnId === turnId;
          if (interrupted && context.interruptedTurnId !== turnId) {
            yield* emit({
              ...(yield* buildEventBase({
                threadId: context.session.threadId,
                turnId,
                raw: event,
              })),
              type: "turn.aborted",
              payload: { reason: "Interrupted by user." },
            });
          }
          context.interruptedTurnId = undefined;
          context.activeTurnId = undefined;
          yield* updateProviderSession(context, { status: "ready" }, { clearActiveTurnId: true });
          yield* emit({
            ...(yield* buildEventBase({
              threadId: context.session.threadId,
              turnId,
              raw: event,
            })),
            type: "turn.completed",
            payload: {
              state: interrupted ? "interrupted" : "completed",
            },
          });
        }
        break;
      }

      case "session.error": {
        if (isMessageAbortedError(event.properties.error)) {
          // OpenCode reports its own `session.abort` as an error named
          // MessageAbortedError with the message "Aborted". Stop, a provider
          // switch, or a streamed AGENT_STOP is what aborts these sessions,
          // so this is the interruption we asked for, not a failure:
          // surfacing it drew a "Runtime error: Aborted" card plus a failed
          // turn with a Resume button every time the user switched providers
          // mid-turn.
          //
          // It is still the end of the turn. Orchestration settles a turn
          // from `turn.completed` (or from its own Stop / switch session
          // writes) and never from `turn.aborted`, so the abort has to close
          // the turn the way Codex's `turn/completed {interrupted}` does.
          // Without it a streamed AGENT_STOP — ingestion interrupts the
          // provider so it stops generating — left the thread "Working" until
          // the user pressed Stop (2026-09-17, 4.5 minutes). Stop and switch
          // flows have already settled or replaced the session by the time
          // this arrives, and ingestion ignores the late completion there.
          const abortedTurnId = context.activeTurnId;
          const requestedByUs =
            abortedTurnId !== undefined && abortedTurnId === context.interruptedTurnId;
          context.activeTurnId = undefined;
          context.activeAgent = undefined;
          context.activeVariant = undefined;
          yield* updateProviderSession(
            context,
            { status: "ready" },
            { clearActiveTurnId: true, clearLastError: true },
          );
          if (abortedTurnId !== undefined) {
            if (!requestedByUs) {
              yield* emit({
                ...(yield* buildEventBase({
                  threadId: context.session.threadId,
                  turnId: abortedTurnId,
                  raw: event,
                })),
                type: "turn.aborted",
                payload: { reason: "Interrupted." },
              });
            }
            yield* emit({
              ...(yield* buildEventBase({
                threadId: context.session.threadId,
                turnId: abortedTurnId,
                raw: event,
              })),
              type: "turn.completed",
              payload: { state: "interrupted" },
            });
          }
          context.interruptedTurnId = undefined;
          break;
        }
        const providerMessage = sessionErrorMessage(event.properties.error);
        const retryableUpstream = isOpenCodeRetryableUpstreamError(event.properties.error);
        const message = retryableUpstream
          ? providerOverloadExhaustedMessage(providerMessage)
          : (openCodeBillingRefusalMessage(event.properties.error, context.session.model) ??
            providerMessage);
        const activeTurnId = context.activeTurnId;
        context.activeTurnId = undefined;
        yield* updateProviderSession(
          context,
          {
            status: "error",
            lastError: message,
          },
          { clearActiveTurnId: true },
        );
        if (activeTurnId) {
          yield* emit({
            ...(yield* buildEventBase({
              threadId: context.session.threadId,
              turnId: activeTurnId,
              raw: event,
            })),
            type: "turn.completed",
            payload: {
              state: "failed",
              errorMessage: message,
              ...(retryableUpstream ? { failureKind: "retryable-upstream" as const } : {}),
            },
          });
        }
        yield* emit({
          ...(yield* buildEventBase({
            threadId: context.session.threadId,
            raw: event,
          })),
          type: "runtime.error",
          payload: {
            message,
            class: "provider_error",
            detail: event.properties.error,
            ...(retryableUpstream ? { failureKind: "retryable-upstream" as const } : {}),
          },
        });
        break;
      }

      default:
        break;
    }
  });

  const startEventPump = Effect.fn("startEventPump")(function* (context: OpenCodeSessionContext) {
    // One AbortController per session scope. The finalizer fires when
    // the scope closes (explicit stop, unexpected exit, or layer
    // shutdown) and cancels the in-flight `event.subscribe` fetch so
    // the async iterable unwinds cleanly.
    const eventsAbortController = new AbortController();
    yield* Scope.addFinalizer(
      context.sessionScope,
      Effect.sync(() => eventsAbortController.abort()),
    );

    // Fibers forked into `context.sessionScope` are interrupted
    // automatically when the scope closes — no bookkeeping required.
    yield* Effect.flatMap(
      runOpenCodeSdk("event.subscribe", () =>
        context.client.event.subscribe(undefined, {
          signal: eventsAbortController.signal,
        }),
      ),
      (subscription) =>
        Stream.fromAsyncIterable(
          subscription.stream,
          (cause) =>
            new OpenCodeRuntimeError({
              operation: "event.subscribe",
              detail: openCodeRuntimeErrorDetail(cause),
              cause,
            }),
        ).pipe(Stream.runForEach((event) => handleSubscribedEvent(context, event))),
    ).pipe(
      Effect.exit,
      Effect.flatMap((exit) =>
        Effect.gen(function* () {
          // Expected paths: caller aborted the fetch or the session
          // has already been marked stopped. Treat as a clean exit.
          if (eventsAbortController.signal.aborted || (yield* Ref.get(context.stopped))) {
            return;
          }
          if (Exit.isFailure(exit)) {
            yield* emitUnexpectedExit(
              context,
              openCodeRuntimeErrorDetail(Cause.squash(exit.cause)),
            );
          }
        }),
      ),
      Effect.forkIn(context.sessionScope),
    );

    if (!context.server.external && context.server.exitCode !== null) {
      yield* context.server.exitCode.pipe(
        Effect.flatMap((code) =>
          Effect.gen(function* () {
            if (yield* Ref.get(context.stopped)) {
              return;
            }
            yield* emitUnexpectedExit(context, `OpenCode server exited unexpectedly (${code}).`);
          }),
        ),
        Effect.forkIn(context.sessionScope),
      );
    }
  });

  return {
    handleSubscribedEvent,
    startEventPump,
  };
}

export type OpenCodeStreamEventHandlers = ReturnType<typeof makeOpenCodeStreamEventHandlers>;
