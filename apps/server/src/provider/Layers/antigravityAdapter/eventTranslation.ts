import {
  ApprovalRequestId,
  EventId,
  RuntimeItemId,
  RuntimeRequestId,
  type ProviderApprovalDecision,
  type ProviderRuntimeEvent,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import {
  ANTIGRAVITY_NETWORK_ERROR_MESSAGE,
  allowOnceForAntigravityMcpServer,
  buildAntigravityElicitationContent,
  classifyAntigravityAssistantChunk,
  normalizeAntigravityAcpToolCall,
  parseAntigravityAcpConfigOptions,
  parseAntigravityAcpToolCallUpdate,
  parseAntigravityElicitationRequest,
  parseAntigravityPermissionRequest,
  selectAntigravityPermissionOptionId,
  type AntigravityAcpToolCallUpdate,
} from "../../antigravityAcp.ts";
import {
  antigravitySubagentTaskId,
  cleanAntigravityResultContent,
  describeAntigravityBackgroundTool,
  extractSubagentConversationId,
  isAntigravitySubagentConversationId,
  summarizeAntigravityBackgroundTaskOutcome,
} from "../../antigravityBackgroundTasks.ts";
import {
  antigravityTranscriptPath,
  type AntigravityTranscriptCursor,
} from "../../antigravityLiveOutput.ts";
import {
  asRecord,
  conversationId,
  countRunningBackgroundTasks,
  hasLiveActiveTurn,
  hasObservedCurrentTurnPlannerEnd,
  hasPendingInteractions,
  type ActiveTurn,
  type AntigravityAdapterContext,
  type LiveProcess,
  type OpenReactiveTurnOptions,
  type ReactiveTurnSettleReason,
  type SessionContext,
  type TrackedToolCall,
} from "./adapterContext.ts";
import type { UserInputReply } from "../../Services/ProviderAdapter.ts";
import type { BackgroundPolling } from "./backgroundPolling.ts";
import { connectedHostServer } from "./hostTools.ts";

export interface EventTranslationDeps {
  readonly openReactiveTurn: (
    context: SessionContext,
    proc: LiveProcess,
    options?: OpenReactiveTurnOptions,
  ) => Effect.Effect<ActiveTurn>;
  readonly scheduleReactiveTurnSettle: (
    context: SessionContext,
    proc: LiveProcess,
    turn: ActiveTurn,
    reason: ReactiveTurnSettleReason,
  ) => Effect.Effect<void>;
}

function mergeToolCallUpdate(
  parsed: AntigravityAcpToolCallUpdate,
  previous: AntigravityAcpToolCallUpdate | undefined,
): AntigravityAcpToolCallUpdate {
  const mergedName = parsed.name ?? previous?.name;
  const mergedArgs = parsed.args !== undefined ? parsed.args : previous?.args;
  const mergedStatus = parsed.status ?? previous?.status;
  const mergedKind = parsed.kind ?? previous?.kind;
  const mergedTitle = parsed.title ?? previous?.title;
  const mergedRawOutput = parsed.rawOutput !== undefined ? parsed.rawOutput : previous?.rawOutput;
  const mergedOutputText =
    parsed.outputText !== undefined ? parsed.outputText : previous?.outputText;
  const mergedErrorMessage =
    parsed.errorMessage !== undefined ? parsed.errorMessage : previous?.errorMessage;
  const mergedDiffBlocks =
    parsed.diffBlocks !== undefined ? parsed.diffBlocks : previous?.diffBlocks;
  const mergedStepIndex = parsed.stepIndex !== undefined ? parsed.stepIndex : previous?.stepIndex;
  return {
    toolCallId: parsed.toolCallId,
    ...(mergedName !== undefined ? { name: mergedName } : {}),
    ...(mergedArgs !== undefined ? { args: mergedArgs } : {}),
    ...(mergedStatus !== undefined ? { status: mergedStatus } : {}),
    ...(mergedKind !== undefined ? { kind: mergedKind } : {}),
    ...(mergedTitle !== undefined ? { title: mergedTitle } : {}),
    ...(mergedRawOutput !== undefined ? { rawOutput: mergedRawOutput } : {}),
    ...(mergedOutputText !== undefined ? { outputText: mergedOutputText } : {}),
    ...(mergedErrorMessage !== undefined ? { errorMessage: mergedErrorMessage } : {}),
    ...(mergedDiffBlocks !== undefined ? { diffBlocks: mergedDiffBlocks } : {}),
    ...(mergedStepIndex !== undefined ? { stepIndex: mergedStepIndex } : {}),
  };
}

export function makeEventTranslation(
  ctx: AntigravityAdapterContext,
  backgroundPolling: BackgroundPolling,
  deps: EventTranslationDeps,
) {
  const {
    config,
    fileSystem,
    path,
    agyHome,
    now,
    nextSequence,
    base,
    emit,
    cancelReactiveSettle,
    maybeStopIdlePoller,
    sendJsonLine,
    flushStreamThinking,
    emitContextUsageSnapshot,
  } = ctx;

  const {
    completeBackgroundTask,
    promoteToolCallToBackgroundTask,
    promoteInFlightBackgroundableTools,
    startOrReviveSubagentTask,
    drainSubagentTranscript,
    ensureSessionPoller,
  } = backgroundPolling;

  const emitAssistantDelta = (context: SessionContext, turn: ActiveTurn, text: string): void => {
    if (text.length === 0) return;
    // If Gemini is speaking while a command/workflow tool is still open,
    // AGY has backgrounded that tool.
    const proc = context.process;
    if (proc) {
      promoteInFlightBackgroundableTools(context, proc);
    }
    flushStreamThinking(context, turn, { force: true, advanceSegment: true });
    turn.textReceived = true;
    turn.textSinceLastTool = true;
    turn.lastPermissionError = null;
    if (!turn.activeAssistantItemId) {
      turn.activeAssistantItemId = RuntimeItemId.make(
        `${turn.id}:assistant:${turn.assistantSegmentIndex++}`,
      );
    }
    emit({
      ...base(context.session.threadId, turn.id),
      itemId: turn.activeAssistantItemId,
      type: "content.delta",
      payload: {
        streamKind: "assistant_text",
        delta: text,
      },
    });
  };

  const flushPendingAssistantWarning = (context: SessionContext, turn: ActiveTurn): void => {
    if (turn.assistantApiError !== null) {
      turn.assistantApiError.lineClosed = true;
    }
    if (turn.assistantWarningBuffer.length === 0) return;
    const buffered = turn.assistantWarningBuffer;
    turn.assistantWarningBuffer = "";
    if (!turn.suppressingAuthErrorSegment) {
      emitAssistantDelta(context, turn, buffered);
    }
  };

  const closeActiveAssistantSegment = (context: SessionContext, turn: ActiveTurn): void => {
    flushPendingAssistantWarning(context, turn);
    turn.suppressingAuthErrorSegment = false;
    const itemId = turn.activeAssistantItemId;
    if (!itemId) return;
    turn.activeAssistantItemId = undefined;
    emit({
      ...base(context.session.threadId, turn.id),
      itemId,
      type: "item.completed",
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });
  };

  const handlePermissionRequest = Effect.fn("AntigravityAdapter.handlePermissionRequest")(
    function* (
      context: SessionContext,
      proc: LiveProcess,
      rpcId: string | number,
      rawParams: unknown,
    ) {
      const parsed = parseAntigravityPermissionRequest(rawParams);
      const replyWithDecision = (decision: ProviderApprovalDecision) => {
        const optionId = selectAntigravityPermissionOptionId(parsed.options, decision);
        return sendJsonLine(proc, {
          jsonrpc: "2.0",
          id: rpcId,
          result: {
            outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" },
          },
        }).pipe(Effect.asVoid);
      };

      // The process's own mode: a change made during this turn waits for the next one.
      if (proc.config.runtimeMode === "full-access") {
        yield* replyWithDecision("acceptForSession");
        return;
      }

      // Solla's own tools carry their own approvals, so AGY's extra question is answered here.
      const hostServer = yield* connectedHostServer(proc);
      const hostToolOption =
        hostServer === undefined
          ? undefined
          : allowOnceForAntigravityMcpServer(rawParams, hostServer);
      if (hostToolOption !== undefined) {
        yield* sendJsonLine(proc, {
          jsonrpc: "2.0",
          id: rpcId,
          result: { outcome: { outcome: "selected", optionId: hostToolOption } },
        });
        return;
      }

      const activeTurn = proc.activeTurn ?? (yield* deps.openReactiveTurn(context, proc));
      if (activeTurn.synthetic) {
        yield* cancelReactiveSettle(proc);
      }

      const requestId = ApprovalRequestId.make(
        `antigravity:${config.instanceId}:${now()}:${nextSequence()}`,
      );
      const runtimeRequestId = RuntimeRequestId.make(requestId);
      const decision = yield* Deferred.make<ProviderApprovalDecision>();
      context.pendingApprovals.set(requestId, { decision, requestType: parsed.requestType });

      emit({
        ...base(context.session.threadId, activeTurn.id),
        requestId: runtimeRequestId,
        type: "request.opened",
        payload: {
          requestType: parsed.requestType,
          detail: parsed.detail,
          args: parsed.toolCall,
        },
      });

      const resolved = yield* Deferred.await(decision);
      context.pendingApprovals.delete(requestId);
      emit({
        ...base(context.session.threadId, activeTurn.id),
        requestId: runtimeRequestId,
        type: "request.resolved",
        payload: {
          requestType: parsed.requestType,
          decision: resolved,
        },
      });
      yield* replyWithDecision(resolved);
      if (
        !proc.closed &&
        proc.activeTurn === activeTurn &&
        activeTurn.synthetic &&
        activeTurn.promptsInFlight === 0 &&
        !activeTurn.settled &&
        !activeTurn.interrupted &&
        !hasPendingInteractions(context)
      ) {
        if (hasObservedCurrentTurnPlannerEnd(proc, activeTurn)) {
          activeTurn.plannerEndObserved = true;
        }
        yield* deps.scheduleReactiveTurnSettle(
          context,
          proc,
          activeTurn,
          activeTurn.plannerEndObserved
            ? "planner_end"
            : activeTurn.textSinceLastTool
              ? "text"
              : "tool",
        );
      }
    },
  );

  const handleElicitationRequest = Effect.fn("AntigravityAdapter.handleElicitationRequest")(
    function* (
      context: SessionContext,
      proc: LiveProcess,
      rpcId: string | number,
      rawParams: unknown,
    ) {
      const parsed = parseAntigravityElicitationRequest(rawParams);
      if (!parsed) {
        yield* sendJsonLine(proc, {
          jsonrpc: "2.0",
          id: rpcId,
          result: { action: "decline" },
        }).pipe(Effect.asVoid);
        return;
      }

      const activeTurn = proc.activeTurn ?? (yield* deps.openReactiveTurn(context, proc));
      if (activeTurn.synthetic) {
        yield* cancelReactiveSettle(proc);
      }

      const requestId = ApprovalRequestId.make(
        `antigravity:${config.instanceId}:${now()}:${nextSequence()}`,
      );
      const runtimeRequestId = RuntimeRequestId.make(requestId);
      const reply = yield* Deferred.make<UserInputReply | null>();
      context.pendingUserInputs.set(requestId, { reply });

      emit({
        ...base(context.session.threadId, activeTurn.id),
        requestId: runtimeRequestId,
        type: "user-input.requested",
        payload: {
          questions: parsed.fields.map((field) => field.question),
        },
      });

      const resolved = yield* Deferred.await(reply);
      context.pendingUserInputs.delete(requestId);

      if (resolved === null) {
        yield* sendJsonLine(proc, {
          jsonrpc: "2.0",
          id: rpcId,
          result: { action: "cancel" },
        }).pipe(Effect.asVoid);
        return;
      }

      emit({
        ...base(context.session.threadId, activeTurn.id),
        requestId: runtimeRequestId,
        type: "user-input.resolved",
        payload: {
          answers: resolved.answers,
        },
      });

      const content = buildAntigravityElicitationContent(parsed, resolved.answers, {
        automatic: resolved.automatic,
      });
      yield* sendJsonLine(proc, {
        jsonrpc: "2.0",
        id: rpcId,
        result: content ? { action: "accept", content } : { action: "decline" },
      }).pipe(Effect.asVoid);

      if (
        !proc.closed &&
        proc.activeTurn === activeTurn &&
        activeTurn.synthetic &&
        activeTurn.promptsInFlight === 0 &&
        !activeTurn.settled &&
        !activeTurn.interrupted &&
        !hasPendingInteractions(context)
      ) {
        if (hasObservedCurrentTurnPlannerEnd(proc, activeTurn)) {
          activeTurn.plannerEndObserved = true;
        }
        yield* deps.scheduleReactiveTurnSettle(
          context,
          proc,
          activeTurn,
          activeTurn.plannerEndObserved
            ? "planner_end"
            : activeTurn.textSinceLastTool
              ? "text"
              : "tool",
        );
      }
    },
  );

  const handleSessionUpdate = Effect.fn("AntigravityAdapter.handleSessionUpdate")(function* (
    context: SessionContext,
    proc: LiveProcess,
    params: unknown,
  ) {
    const paramsRecord = asRecord(params);
    const update = asRecord(paramsRecord?.update);
    if (!update) return;
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : undefined;
    if (!kind) return;

    if (kind === "config_option_update") {
      const next = parseAntigravityAcpConfigOptions(update.configOptions);
      if (next.length > 0) proc.configOptions = next;
      return;
    }
    if (kind === "current_mode_update") {
      if (typeof update.currentModeId === "string" && update.currentModeId.trim()) {
        proc.currentModeId = update.currentModeId.trim();
      }
      return;
    }

    if (kind === "usage_update") {
      const used =
        typeof update.used === "number" && Number.isFinite(update.used)
          ? Math.round(update.used)
          : 0;
      const size =
        typeof update.size === "number" && Number.isFinite(update.size)
          ? Math.round(update.size)
          : 0;
      const turn = proc.activeTurn;
      if (!turn || turn.interrupted || turn.settled) return;
      turn.sawServerActivity = true;
      if (used > 0) {
        context.lastContextWindow = { used, ...(size > 0 ? { max: size } : {}) };
        emitContextUsageSnapshot(context, turn, {
          usedTokens: used,
          ...(size > 0 ? { maxTokens: size } : {}),
        });
      }
      if (turn.synthetic && turn.promptsInFlight === 0) {
        yield* deps.scheduleReactiveTurnSettle(context, proc, turn, "usage");
      }
      return;
    }

    if (kind === "agent_thought_chunk") {
      const content = asRecord(update.content);
      const text = content?.type === "text" && typeof content.text === "string" ? content.text : "";
      if (text.length === 0) return;
      const turn = proc.activeTurn ?? (yield* deps.openReactiveTurn(context, proc));
      if (turn.interrupted || turn.settled) return;
      flushPendingAssistantWarning(context, turn);
      turn.suppressingAuthErrorSegment = false;
      turn.sawServerActivity = true;
      turn.textSinceLastTool = false;
      turn.plannerEndObserved = false;
      turn.streamThinkingSeen = true;
      turn.streamThinkingText += text;
      flushStreamThinking(context, turn);
      if (turn.synthetic && turn.promptsInFlight === 0) {
        yield* deps.scheduleReactiveTurnSettle(context, proc, turn, "thought");
      }
      return;
    }

    if (kind === "agent_message_chunk") {
      const content = asRecord(update.content);
      const text = content?.type === "text" && typeof content.text === "string" ? content.text : "";
      if (text.length === 0) return;
      const turn = proc.activeTurn ?? (yield* deps.openReactiveTurn(context, proc));
      if (turn.interrupted || turn.settled) return;
      turn.sawServerActivity = true;

      if (turn.assistantUsageError !== null) {
        turn.assistantUsageError = (turn.assistantUsageError + text).slice(0, 512);
        return;
      }
      if (turn.suppressingAuthErrorSegment) {
        turn.transientAuthFailure = `${turn.transientAuthFailure ?? ""}${text}`;
        if (turn.synthetic && turn.promptsInFlight === 0) {
          yield* deps.scheduleReactiveTurnSettle(context, proc, turn, "planner_end");
        }
        return;
      }

      let incoming = text;
      while (incoming.length > 0) {
        const pendingApiError = turn.assistantApiError;
        if (pendingApiError !== null) {
          if (!pendingApiError.lineClosed) {
            const newlineMatch = /\r?\n/.exec(incoming);
            if (!newlineMatch) {
              pendingApiError.detail = (pendingApiError.detail + incoming).slice(0, 512);
              if (!pendingApiError.retryable && turn.synthetic && turn.promptsInFlight === 0) {
                yield* deps.scheduleReactiveTurnSettle(context, proc, turn, "planner_end");
              }
              return;
            }
            const beforeNewline = incoming.slice(0, newlineMatch.index);
            if (beforeNewline.length > 0) {
              pendingApiError.detail = (pendingApiError.detail + beforeNewline).slice(0, 512);
            }
            pendingApiError.lineClosed = true;
            incoming = incoming.slice(newlineMatch.index + newlineMatch[0].length);
            if (incoming.trim().length === 0) {
              if (!pendingApiError.retryable && turn.synthetic && turn.promptsInFlight === 0) {
                yield* deps.scheduleReactiveTurnSettle(context, proc, turn, "planner_end");
              }
              return;
            }
          } else if (incoming.trim().length === 0) {
            if (!pendingApiError.retryable && turn.synthetic && turn.promptsInFlight === 0) {
              yield* deps.scheduleReactiveTurnSettle(context, proc, turn, "planner_end");
            }
            return;
          }

          if (!pendingApiError.retryable) {
            if (turn.synthetic && turn.promptsInFlight === 0) {
              yield* deps.scheduleReactiveTurnSettle(context, proc, turn, "planner_end");
            }
            return;
          }

          // Non-whitespace assistant text after a closed retryable notice means
          // agy carried on within the same turn, so drop the notice and process
          // the new text normally.
          turn.assistantApiError = null;
        }

        const candidate = turn.assistantWarningBuffer + incoming;
        const classification = classifyAntigravityAssistantChunk(candidate);
        if (classification === "prefix") {
          turn.assistantWarningBuffer = candidate;
          if (turn.synthetic && turn.promptsInFlight === 0) {
            yield* deps.scheduleReactiveTurnSettle(context, proc, turn, "text");
          }
          return;
        }
        if (classification === "usage-error") {
          turn.assistantWarningBuffer = "";
          turn.assistantUsageError = candidate
            .trimStart()
            .replace(/^⚠️?\s*/u, "")
            .slice(0, 512);
          if (turn.synthetic && turn.promptsInFlight === 0) {
            yield* deps.scheduleReactiveTurnSettle(context, proc, turn, "planner_end");
          }
          return;
        }
        if (classification === "auth-error") {
          turn.assistantWarningBuffer = "";
          if (turn.activeAssistantItemId !== undefined) {
            closeActiveAssistantSegment(context, turn);
          }
          turn.suppressingAuthErrorSegment = true;
          turn.transientAuthFailure = candidate.trimStart();
          if (turn.synthetic && turn.promptsInFlight === 0) {
            yield* deps.scheduleReactiveTurnSettle(context, proc, turn, "planner_end");
          }
          return;
        }
        // A reactive wakeup turn has no recovery obligation to retry
        // `retryable-upstream` (and ingestion suppresses its `runtime.error`
        // and `lastError`), so retryable notices stay visible on synthetic turns.
        if (
          (classification === "network-error" || classification === "retryable-api-error") &&
          !turn.synthetic
        ) {
          turn.assistantWarningBuffer = "";
          if (classification === "network-error") {
            turn.assistantApiError = {
              detail: ANTIGRAVITY_NETWORK_ERROR_MESSAGE,
              retryable: true,
              lineClosed: true,
            };
            return;
          }
          const stripped = candidate.trimStart().replace(/^⚠️?[ \t]*/u, "");
          const newlineMatch = /\r?\n/.exec(stripped);
          if (!newlineMatch) {
            turn.assistantApiError = {
              detail: stripped.slice(0, 512),
              retryable: true,
              lineClosed: false,
            };
            return;
          }
          turn.assistantApiError = {
            detail: stripped.slice(0, newlineMatch.index).slice(0, 512),
            retryable: true,
            lineClosed: true,
          };
          incoming = stripped.slice(newlineMatch.index + newlineMatch[0].length);
          continue;
        }
        if (classification === "fatal-api-error") {
          turn.assistantWarningBuffer = "";
          const stripped = candidate.trimStart().replace(/^⚠️?[ \t]*/u, "");
          const newlineMatch = /\r?\n/.exec(stripped);
          turn.assistantApiError = {
            detail: (newlineMatch ? stripped.slice(0, newlineMatch.index) : stripped).slice(0, 512),
            retryable: false,
            lineClosed: newlineMatch !== null,
          };
          if (turn.synthetic && turn.promptsInFlight === 0) {
            yield* deps.scheduleReactiveTurnSettle(context, proc, turn, "planner_end");
          }
          return;
        }

        turn.assistantWarningBuffer = "";
        emitAssistantDelta(context, turn, candidate);

        if (turn.synthetic && turn.promptsInFlight === 0) {
          yield* deps.scheduleReactiveTurnSettle(context, proc, turn, "text");
        }
        return;
      }
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const parsed = parseAntigravityAcpToolCallUpdate(update);
      if (!parsed) return;

      const existingTracked = proc.inFlightToolCalls.get(parsed.toolCallId);
      const isTerminal = parsed.status === "completed" || parsed.status === "failed";

      // A backgrounded or prior-turn tool finishing (either while idle or while
      // a newer turn is already active): emit its completion row and
      // `task.completed` on its launching turn without disturbing an active
      // turn's settle state, and when idle open a reactive wakeup turn if the
      // task completed naturally.
      if (
        existingTracked &&
        (!proc.activeTurn ||
          existingTracked.backgrounded ||
          existingTracked.turnId !== proc.activeTurn.id)
      ) {
        const merged = mergeToolCallUpdate(parsed, existingTracked.merged);
        existingTracked.merged = merged;
        const normalized = normalizeAntigravityAcpToolCall({
          itemId: existingTracked.itemId,
          merged,
        });
        if (isTerminal) {
          existingTracked.terminal = true;
          proc.inFlightToolCalls.delete(parsed.toolCallId);
          proc.pendingSubagentRevivals.delete(parsed.toolCallId);
          emit({
            ...base(context.session.threadId, existingTracked.turnId),
            itemId: existingTracked.itemId,
            type: "item.completed",
            payload: {
              itemType: normalized.itemType,
              status: normalized.status,
              title: normalized.title,
              ...(normalized.detail ? { detail: normalized.detail } : {}),
              data: normalized.data,
            },
          });
          const taskId = proc.taskIdByToolCallId.get(parsed.toolCallId);
          const task = taskId ? proc.backgroundTasks.get(taskId) : undefined;
          let completedNaturally = false;
          if (task && task.status === "running") {
            const taskStatus = normalized.status === "failed" ? "failed" : "completed";
            const rawExitCode = normalized.data.exitCode;
            const exitCode = typeof rawExitCode === "number" ? rawExitCode : undefined;
            completeBackgroundTask(context, proc, task, {
              status: taskStatus,
              summary: summarizeAntigravityBackgroundTaskOutcome({
                status: taskStatus,
                detail: normalized.detail,
                exitCode,
              }),
              output: cleanAntigravityResultContent(merged.outputText ?? normalized.detail),
              outputFormat: task.kind === "subagent" ? "markdown" : "plain",
            });
            completedNaturally = true;
          }
          if (completedNaturally && !hasLiveActiveTurn(context, proc) && !proc.closed) {
            const wakeupTurn = yield* deps.openReactiveTurn(context, proc, {
              source: "wakeup_pending_transcript",
            });
            yield* deps.scheduleReactiveTurnSettle(context, proc, wakeupTurn, "wakeup");
          } else {
            yield* maybeStopIdlePoller(proc);
          }
        }
        return;
      }

      // A new tool call arriving when idle means AGY woke up reactively.
      const turn = proc.activeTurn ?? (yield* deps.openReactiveTurn(context, proc));
      if (turn.interrupted || turn.settled) return;
      flushPendingAssistantWarning(context, turn);
      turn.suppressingAuthErrorSegment = false;
      turn.sawServerActivity = true;
      turn.textSinceLastTool = false;
      if (!existingTracked) {
        turn.toolCallsSeen += 1;
        turn.plannerEndObserved = false;
      } else if (!isTerminal) {
        turn.plannerEndObserved = false;
      }

      // Starting another tool while an earlier command/workflow is still running
      // proves that earlier tool was backgrounded.
      if (!existingTracked) {
        promoteInFlightBackgroundableTools(context, proc, parsed.toolCallId);
      }

      flushStreamThinking(context, turn, { force: true, advanceSegment: true });
      closeActiveAssistantSegment(context, turn);

      const merged = mergeToolCallUpdate(parsed, existingTracked?.merged);

      const itemId =
        existingTracked?.itemId ?? RuntimeItemId.make(`${turn.id}:tool:${parsed.toolCallId}`);
      const descriptor = describeAntigravityBackgroundTool({
        name: merged.name,
        args: merged.args,
        fallbackTitle: merged.title,
      });

      const tracked: TrackedToolCall = existingTracked ?? {
        toolCallId: parsed.toolCallId,
        itemId,
        turnId: turn.id,
        startedAtMillis: DateTime.toEpochMillis(DateTime.nowUnsafe()),
        backgroundKind: descriptor.kind,
        backgroundDescription: descriptor.description,
        ...(descriptor.commandLine ? { commandLine: descriptor.commandLine } : {}),
        merged,
        stepIndex: merged.stepIndex ?? null,
        logSize: null,
        tail: "",
        publishedAtMillis: 0,
        backgrounded: false,
        terminal: false,
      };
      tracked.merged = merged;
      if (merged.stepIndex !== undefined && tracked.stepIndex === null) {
        tracked.stepIndex = merged.stepIndex;
      }

      if (!existingTracked) {
        proc.inFlightToolCalls.set(parsed.toolCallId, tracked);
        if (merged.name === "invoke_subagent") {
          proc.pendingSubagentSpawns.push({
            toolCallId: parsed.toolCallId,
            title: descriptor.description,
            startedAtMillis: tracked.startedAtMillis,
          });
        }
      }

      const errorText = (merged.errorMessage ?? merged.outputText ?? "").trim();
      if (merged.status === "failed" && /permission check failed/i.test(errorText)) {
        turn.lastPermissionError = errorText;
      } else if (merged.status === "completed" && !merged.errorMessage) {
        if (/permission check failed/i.test(errorText)) {
          turn.lastPermissionError = errorText;
        } else {
          turn.lastPermissionError = null;
        }
      }

      const normalized = normalizeAntigravityAcpToolCall({ itemId, merged });
      const signature = `${isTerminal ? "done" : "run"}:${normalized.itemType}:${normalized.status}:${normalized.title}:${normalized.detail ?? ""}:${merged.diffBlocks?.length ?? 0}`;
      if (turn.publishedToolSignatures.get(parsed.toolCallId) !== signature) {
        turn.publishedToolSignatures.set(parsed.toolCallId, signature);
        const event: ProviderRuntimeEvent = {
          ...base(context.session.threadId, turn.id),
          itemId,
          type: isTerminal ? "item.completed" : "item.updated",
          payload: {
            itemType: normalized.itemType,
            status: normalized.status,
            title: normalized.title,
            ...(normalized.detail ? { detail: normalized.detail } : {}),
            data: normalized.data,
          },
        };
        if (event.type === "item.updated" && event.payload.itemType === "command_execution") {
          const row = {
            ...event,
            eventId:
              tracked.runningCommandRow?.eventId ??
              EventId.make(`antigravity:${config.instanceId}:${event.itemId}:running`),
            createdAt: tracked.runningCommandRow?.createdAt ?? event.createdAt,
          };
          tracked.runningCommandRow = row;
          emit(row);
        } else {
          emit(event);
        }
      }

      if (!isTerminal && descriptor.immediate) {
        promoteToolCallToBackgroundTask(context, proc, tracked);
      }

      // Capture the subagent's pre-message transcript EOF on `send_message`
      // start when this ACP process hasn't seen that subagent yet (e.g. after a
      // 401 respawn or server restart), so reviving it skips prior rounds while
      // still catching the new round's activity.
      if (!isTerminal && merged.name === "send_message") {
        const sendArgs = asRecord(merged.args);
        const recipient =
          typeof sendArgs?.Recipient === "string" ? sendArgs.Recipient.trim() : undefined;
        const parentConversation =
          proc.sessionId ??
          proc.transcript.conversation ??
          conversationId(context.session.resumeCursor);
        if (
          recipient &&
          recipient.toLowerCase() !== parentConversation?.toLowerCase() &&
          isAntigravitySubagentConversationId(recipient) &&
          !proc.backgroundTasks.has(antigravitySubagentTaskId(recipient)) &&
          !proc.pendingSubagentRevivals.has(parsed.toolCallId) &&
          agyHome
        ) {
          const subPath = antigravityTranscriptPath(path, {
            home: agyHome,
            conversationId: recipient,
          });
          if (subPath !== null) {
            const info = yield* fileSystem.stat(subPath).pipe(Effect.orElseSucceed(() => null));
            if (proc.closed || turn.interrupted || turn.settled) return;
            if (info !== null && info.type === "File") {
              proc.pendingSubagentRevivals.set(parsed.toolCallId, {
                conversationId: recipient,
                cursor: { offset: info.size, skippingLine: false },
              });
            }
          }
        }
      }

      if (isTerminal) {
        const pendingRevival = proc.pendingSubagentRevivals.get(parsed.toolCallId);
        proc.pendingSubagentRevivals.delete(parsed.toolCallId);
        tracked.terminal = true;
        proc.inFlightToolCalls.delete(parsed.toolCallId);

        // Complete a backgrounded command/schedule/workflow if tracked.
        const linkedTaskId = proc.taskIdByToolCallId.get(parsed.toolCallId);
        const linkedTask = linkedTaskId ? proc.backgroundTasks.get(linkedTaskId) : undefined;
        if (linkedTask && linkedTask.status === "running") {
          const taskStatus = normalized.status === "failed" ? "failed" : "completed";
          const rawExitCode = normalized.data.exitCode;
          const exitCode = typeof rawExitCode === "number" ? rawExitCode : undefined;
          completeBackgroundTask(context, proc, linkedTask, {
            status: taskStatus,
            summary: summarizeAntigravityBackgroundTaskOutcome({
              status: taskStatus,
              detail: normalized.detail,
              exitCode,
            }),
            output: cleanAntigravityResultContent(merged.outputText ?? normalized.detail),
            outputFormat: linkedTask.kind === "subagent" ? "markdown" : "plain",
          });
        }

        // Handle subagent spawn output directly if `invoke_subagent` carried conversationId on wire.
        if (merged.name === "invoke_subagent") {
          const subConvId = extractSubagentConversationId(merged.outputText);
          if (subConvId) {
            const spawnIdx = proc.pendingSubagentSpawns.findIndex(
              (entry) => entry.toolCallId === parsed.toolCallId,
            );
            const spawnInfo =
              spawnIdx >= 0 ? proc.pendingSubagentSpawns.splice(spawnIdx, 1)[0] : undefined;
            startOrReviveSubagentTask(context, proc, {
              conversationId: subConvId,
              title: spawnInfo?.title ?? descriptor.description,
              startedAtMillis: spawnInfo?.startedAtMillis ?? tracked.startedAtMillis,
            });
          } else if (merged.status === "failed") {
            const spawnIdx = proc.pendingSubagentSpawns.findIndex(
              (entry) => entry.toolCallId === parsed.toolCallId,
            );
            if (spawnIdx >= 0) proc.pendingSubagentSpawns.splice(spawnIdx, 1);
          }
        }

        // Handle explicit `manage_subagents` kills and `send_message` revivals.
        const argsRecord = asRecord(merged.args);
        if (merged.name === "manage_subagents" && merged.status === "completed") {
          const action = typeof argsRecord?.Action === "string" ? argsRecord.Action : undefined;
          if (action === "kill_all") {
            const killNowMillis = yield* Clock.currentTimeMillis;
            for (const task of proc.backgroundTasks.values()) {
              if (task.kind === "subagent" && task.status === "running") {
                yield* drainSubagentTranscript(context, proc, task, killNowMillis, {
                  emitUpdates: false,
                  allowComplete: false,
                });
                completeBackgroundTask(context, proc, task, {
                  status: "stopped",
                  summary: "Sub-agent stopped.",
                });
              }
            }
          } else if (action === "kill" && Array.isArray(argsRecord?.ConversationIds)) {
            const killNowMillis = yield* Clock.currentTimeMillis;
            for (const rawId of argsRecord.ConversationIds) {
              if (typeof rawId !== "string") continue;
              const task = proc.backgroundTasks.get(antigravitySubagentTaskId(rawId));
              if (task && task.status === "running") {
                yield* drainSubagentTranscript(context, proc, task, killNowMillis, {
                  emitUpdates: false,
                  allowComplete: false,
                });
                completeBackgroundTask(context, proc, task, {
                  status: "stopped",
                  summary: "Sub-agent stopped.",
                });
              }
            }
          }
        } else if (merged.name === "manage_task" && merged.status === "completed") {
          const action = typeof argsRecord?.Action === "string" ? argsRecord.Action : undefined;
          const rawTaskId = typeof argsRecord?.TaskId === "string" ? argsRecord.TaskId : undefined;
          if (action === "kill" && rawTaskId) {
            const mappedId = proc.taskIdByNativeTaskId.get(rawTaskId);
            const task = mappedId ? proc.backgroundTasks.get(mappedId) : undefined;
            if (task && task.status === "running") {
              completeBackgroundTask(context, proc, task, {
                status: "stopped",
                summary: "Background task stopped.",
              });
            }
          }
        } else if (merged.name === "send_message" && normalized.status === "completed") {
          const recipient =
            typeof argsRecord?.Recipient === "string" ? argsRecord.Recipient.trim() : undefined;
          if (recipient) {
            const existing = proc.backgroundTasks.get(antigravitySubagentTaskId(recipient));
            if (existing) {
              if (existing.status !== "running") {
                startOrReviveSubagentTask(context, proc, {
                  conversationId: recipient,
                  title: existing.title,
                });
              }
            } else {
              const parentConversation =
                proc.sessionId ??
                proc.transcript.conversation ??
                conversationId(context.session.resumeCursor);
              if (
                recipient.toLowerCase() !== parentConversation?.toLowerCase() &&
                isAntigravitySubagentConversationId(recipient)
              ) {
                let verifiedCursor: AntigravityTranscriptCursor | null =
                  pendingRevival && pendingRevival.conversationId === recipient
                    ? pendingRevival.cursor
                    : null;
                if (verifiedCursor === null && agyHome) {
                  const subPath = antigravityTranscriptPath(path, {
                    home: agyHome,
                    conversationId: recipient,
                  });
                  if (subPath !== null) {
                    const info = yield* fileSystem
                      .stat(subPath)
                      .pipe(Effect.orElseSucceed(() => null));
                    if (proc.closed || turn.interrupted || turn.settled) return;
                    if (info !== null && info.type === "File") {
                      verifiedCursor = { offset: info.size, skippingLine: false };
                    }
                  }
                }
                if (verifiedCursor !== null) {
                  const currentExisting = proc.backgroundTasks.get(
                    antigravitySubagentTaskId(recipient),
                  );
                  if (!currentExisting || currentExisting.status !== "running") {
                    startOrReviveSubagentTask(context, proc, {
                      conversationId: recipient,
                      title: currentExisting?.title,
                      startedAtMillis: tracked.startedAtMillis,
                      initialCursor: verifiedCursor,
                    });
                  }
                }
              }
            }
          }
        }
      }

      if (countRunningBackgroundTasks(proc) > 0) {
        yield* ensureSessionPoller(context, proc);
      }

      if (turn.synthetic && turn.promptsInFlight === 0) {
        if (isTerminal || tracked.backgrounded) {
          if (hasObservedCurrentTurnPlannerEnd(proc, turn)) {
            turn.plannerEndObserved = true;
          }
          yield* deps.scheduleReactiveTurnSettle(
            context,
            proc,
            turn,
            turn.plannerEndObserved ? "planner_end" : "tool",
          );
        } else {
          yield* cancelReactiveSettle(proc);
        }
      }
    }
  });

  return {
    emitAssistantDelta,
    flushPendingAssistantWarning,
    closeActiveAssistantSegment,
    handlePermissionRequest,
    handleElicitationRequest,
    handleSessionUpdate,
  };
}

export type EventTranslation = ReturnType<typeof makeEventTranslation>;
