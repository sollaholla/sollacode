import { RuntimeTaskId, type TurnId } from "@t3tools/contracts";
import { parseAntigravityTranscriptThought } from "@t3tools/shared/antigravityTools";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Predicate from "effect/Predicate";
import { sumAntigravityAcpUsage } from "../../antigravityAcp.ts";
import {
  antigravityLivenessHeartbeatTask,
  antigravityNativeTaskId,
  antigravitySubagentTaskId,
  antigravityTaskTypeForKind,
  antigravityToolTaskId,
  parseAntigravityParentTranscriptEvent,
  parseAntigravitySubagentTranscriptLine,
  summarizeAntigravitySubagentResult,
  type AntigravityBackgroundTaskKind,
} from "../../antigravityBackgroundTasks.ts";
import {
  antigravityLiveOutputIntervalMillis,
  antigravityTaskLogPath,
  antigravityTranscriptEnd,
  antigravityTranscriptPath,
  readAntigravityTaskLogTail,
  readAntigravityTranscriptLines,
  type AntigravityTranscriptCursor,
} from "../../antigravityLiveOutput.ts";
import {
  ANTIGRAVITY_THINKING_MAX_CHARS,
  antigravityThinkingEvent,
} from "../../antigravityRuntime.ts";
import {
  TASK_LOG_NAME_PATTERN,
  conversationId,
  countRunningBackgroundTasks,
  hasLiveActiveTurn,
  hasObservedCurrentTurnPlannerEnd,
  hasOpenForegroundToolCalls,
  hasPendingInteractions,
  type ActiveTurn,
  type AntigravityAdapterContext,
  type LiveProcess,
  type OpenReactiveTurnOptions,
  type ReactiveTurnSettleReason,
  type SessionContext,
  type TrackedBackgroundTask,
  type TrackedToolCall,
} from "./adapterContext.ts";

export interface BackgroundPollingDeps {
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
  readonly closeIdleProcessForRecycle: (
    context: SessionContext,
    proc: LiveProcess,
  ) => Effect.Effect<void>;
}

export function makeBackgroundPolling(ctx: AntigravityAdapterContext, deps: BackgroundPollingDeps) {
  const { config, liveOutputPollDuration, fileSystem, path, agyHome, scope, base, emit } = ctx;

  const announceBackgroundTaskStarted = (
    context: SessionContext,
    proc: LiveProcess,
    task: TrackedBackgroundTask,
    turnId?: TurnId,
  ): void => {
    emit({
      ...base(context.session.threadId, turnId ?? proc.activeTurn?.id),
      type: "task.started",
      payload: {
        taskId: RuntimeTaskId.make(task.taskId),
        description: task.title,
        taskType: task.taskType,
      },
    });
  };

  const emitBackgroundTaskProgress = (
    context: SessionContext,
    proc: LiveProcess,
    task: TrackedBackgroundTask,
    nowMillis: number,
    options?: {
      readonly output?: string | undefined;
      readonly outputFormat?: "markdown" | "plain" | undefined;
    },
  ): void => {
    if (task.status !== "running") return;
    emit({
      ...base(context.session.threadId, proc.activeTurn?.id),
      type: "task.progress",
      payload: {
        taskId: RuntimeTaskId.make(task.taskId),
        title: task.title,
        description: task.title,
        ...(task.summary ? { summary: task.summary } : {}),
        ...(options?.output?.trim() ? { output: options.output.trim() } : {}),
        ...(options?.outputFormat ? { outputFormat: options.outputFormat } : {}),
        ...(task.lastToolName ? { lastToolName: task.lastToolName } : {}),
        ...(task.kind === "subagent"
          ? {
              usage: {
                tool_uses: task.toolUses,
                ...(task.totalTokens > 0 ? { total_tokens: task.totalTokens } : {}),
                duration_ms: Math.max(0, nowMillis - task.startedAtMillis),
              },
            }
          : {}),
      },
    });
  };

  const completeBackgroundTask = (
    context: SessionContext,
    proc: LiveProcess,
    task: TrackedBackgroundTask,
    outcome: {
      readonly status: "completed" | "failed" | "stopped";
      readonly summary?: string | undefined;
      readonly output?: string | undefined;
      readonly outputFormat?: "markdown" | "plain" | undefined;
    },
  ): void => {
    if (task.status !== "running") return;
    task.status = outcome.status;
    const pendingReply = task.pendingSubagentReplyOutput;
    delete task.pendingSubagentReplyOutput;
    if (outcome.summary?.trim()) {
      task.summary = outcome.summary.trim();
    }
    const trimmedOutput = (outcome.output ?? pendingReply)?.trim();
    const outputFormat = outcome.outputFormat ?? (task.kind === "subagent" ? "markdown" : "plain");
    const nowMillis = DateTime.toEpochMillis(DateTime.nowUnsafe());
    emit({
      ...base(context.session.threadId, proc.activeTurn?.id),
      type: "task.completed",
      payload: {
        taskId: RuntimeTaskId.make(task.taskId),
        status: outcome.status,
        title: task.title,
        ...(task.summary ? { summary: task.summary } : {}),
        ...(trimmedOutput ? { output: trimmedOutput, outputFormat } : {}),
        ...(task.kind === "subagent" && (task.toolUses > 0 || task.totalTokens > 0)
          ? {
              usage: {
                tool_uses: task.toolUses,
                ...(task.totalTokens > 0 ? { total_tokens: task.totalTokens } : {}),
                duration_ms: Math.max(0, nowMillis - task.startedAtMillis),
              },
            }
          : {}),
      },
    });
  };

  const stopAllRunningBackgroundTasks = (
    context: SessionContext,
    proc: LiveProcess,
    summary: string,
  ): void => {
    for (const task of proc.backgroundTasks.values()) {
      if (task.status === "running") {
        completeBackgroundTask(context, proc, task, { status: "stopped", summary });
      }
    }
  };

  const promoteToolCallToBackgroundTask = (
    context: SessionContext,
    proc: LiveProcess,
    tracked: TrackedToolCall,
    options?: {
      readonly nativeTaskId?: string | undefined;
      readonly stepIndex?: number | null | undefined;
      readonly description?: string | undefined;
    },
  ): TrackedBackgroundTask | undefined => {
    if (tracked.terminal) return undefined;
    const existingTaskId = proc.taskIdByToolCallId.get(tracked.toolCallId);
    if (existingTaskId) {
      const existing = proc.backgroundTasks.get(existingTaskId);
      if (existing) {
        if (options?.nativeTaskId && !existing.nativeTaskId) {
          existing.nativeTaskId = options.nativeTaskId;
          proc.taskIdByNativeTaskId.set(options.nativeTaskId, existing.taskId);
        }
        if (options?.stepIndex != null && existing.stepIndex === null) {
          existing.stepIndex = options.stepIndex;
          tracked.stepIndex = options.stepIndex;
        }
        return existing;
      }
    }
    const kind = tracked.backgroundKind;
    if (!kind || kind === "subagent") return undefined;

    tracked.backgrounded = true;
    const stepIndex = options?.stepIndex ?? tracked.stepIndex;
    if (stepIndex !== null) {
      tracked.stepIndex = stepIndex;
    }
    const taskId = antigravityToolTaskId(tracked.toolCallId);
    const task: TrackedBackgroundTask = {
      taskId,
      kind,
      taskType: antigravityTaskTypeForKind(kind),
      title: tracked.backgroundDescription || options?.description || "Background task",
      status: "running",
      startedAtMillis: tracked.startedAtMillis,
      toolCallId: tracked.toolCallId,
      ...(options?.nativeTaskId ? { nativeTaskId: options.nativeTaskId } : {}),
      stepIndex,
      ...(tracked.commandLine ? { commandLine: tracked.commandLine } : {}),
      toolUses: 0,
      totalTokens: 0,
      logSize: tracked.logSize,
      tail: tracked.tail,
      publishedAtMillis: tracked.publishedAtMillis,
    };
    proc.backgroundTasks.set(taskId, task);
    proc.taskIdByToolCallId.set(tracked.toolCallId, taskId);
    if (options?.nativeTaskId) {
      proc.taskIdByNativeTaskId.set(options.nativeTaskId, taskId);
    }
    announceBackgroundTaskStarted(context, proc, task, tracked.turnId);
    return task;
  };

  const promoteInFlightBackgroundableTools = (
    context: SessionContext,
    proc: LiveProcess,
    excludeToolCallId?: string,
  ): void => {
    for (const tracked of proc.inFlightToolCalls.values()) {
      if (tracked.toolCallId === excludeToolCallId) continue;
      if (tracked.terminal || tracked.backgrounded) continue;
      if (
        tracked.backgroundKind === "command" ||
        tracked.backgroundKind === "schedule" ||
        tracked.backgroundKind === "workflow"
      ) {
        promoteToolCallToBackgroundTask(context, proc, tracked);
      }
    }
  };

  const startOrReviveSubagentTask = (
    context: SessionContext,
    proc: LiveProcess,
    input: {
      readonly conversationId: string;
      readonly title?: string | undefined;
      readonly startedAtMillis?: number | undefined;
      readonly initialCursor?: AntigravityTranscriptCursor | undefined;
    },
  ): TrackedBackgroundTask => {
    if (input.title) {
      context.knownSubagentTitles.set(input.conversationId, input.title);
    }
    const taskId = antigravitySubagentTaskId(input.conversationId);
    const existing = proc.backgroundTasks.get(taskId);
    if (existing) {
      if (existing.status !== "running") {
        existing.status = "running";
        existing.subagentAwaitingWakeup = true;
        existing.subagentRepliedToCaller = false;
        if (input.title) existing.title = input.title;
        announceBackgroundTaskStarted(context, proc, existing);
      }
      return existing;
    }
    const task: TrackedBackgroundTask = {
      taskId,
      kind: "subagent",
      taskType: "local_agent",
      title: input.title ?? context.knownSubagentTitles.get(input.conversationId) ?? "Sub-agent",
      status: "running",
      startedAtMillis: input.startedAtMillis ?? DateTime.toEpochMillis(DateTime.nowUnsafe()),
      stepIndex: null,
      subagentConversationId: input.conversationId,
      subagentTranscriptCursor: input.initialCursor ?? { offset: 0n, skippingLine: false },
      subagentRepliedToCaller: false,
      toolUses: 0,
      totalTokens: 0,
      logSize: null,
      tail: "",
      publishedAtMillis: 0,
    };
    proc.backgroundTasks.set(taskId, task);
    announceBackgroundTaskStarted(context, proc, task);
    const bufferedCompletion = proc.pendingSubagentCompletions.get(input.conversationId);
    if (bufferedCompletion) {
      proc.pendingSubagentCompletions.delete(input.conversationId);
      completeBackgroundTask(context, proc, task, {
        status: "completed",
        summary: bufferedCompletion.summary,
        output: bufferedCompletion.fullOutput,
        outputFormat: "markdown",
      });
      if (proc.activeTurn && !proc.activeTurn.settled && !proc.activeTurn.interrupted) {
        proc.activeTurn.completedBackgroundTaskDuringTurn = true;
        proc.activeTurn.sawWakeupSystemMessageDuringTurn = true;
      }
    }
    return task;
  };

  const drainSubagentTranscript = (
    context: SessionContext,
    proc: LiveProcess,
    task: TrackedBackgroundTask,
    nowMillis: number,
    options?: {
      readonly emitUpdates?: boolean;
      readonly allowComplete?: boolean;
      readonly settlingTurn?: boolean;
    },
  ): Effect.Effect<{ readonly completedNaturally: boolean }> =>
    Effect.gen(function* () {
      if (!agyHome || task.kind !== "subagent" || !task.subagentConversationId) {
        return { completedNaturally: false };
      }
      const subPath = antigravityTranscriptPath(path, {
        home: agyHome,
        conversationId: task.subagentConversationId,
      });
      if (subPath === null) return { completedNaturally: false };
      const parentConversation = proc.sessionId ?? conversationId(context.session.resumeCursor);
      const cursor = task.subagentTranscriptCursor ?? { offset: 0n, skippingLine: false };
      const read = yield* readAntigravityTranscriptLines(subPath, cursor);
      task.subagentTranscriptCursor = read.cursor;
      let changed = false;
      let subagentCompleted = false;
      for (const line of read.lines) {
        const delta = parseAntigravitySubagentTranscriptLine(line);
        if (!delta) continue;
        if (delta.woken) {
          const isRevivalWakeup =
            delta.stepIndex !== 0 &&
            (!parentConversation ||
              !delta.wokenBySender ||
              delta.wokenBySender === parentConversation);
          if (task.subagentAwaitingWakeup) {
            if (isRevivalWakeup) {
              task.subagentAwaitingWakeup = false;
              task.subagentRepliedToCaller = false;
              delete task.pendingSubagentReplyOutput;
              subagentCompleted = false;
            }
          } else {
            task.subagentRepliedToCaller = false;
            delete task.pendingSubagentReplyOutput;
            subagentCompleted = false;
          }
        }
        if (delta.toolUsesDelta > 0) {
          task.toolUses += delta.toolUsesDelta;
          changed = true;
          subagentCompleted = false;
          if (!task.subagentAwaitingWakeup) {
            const repliedToParent = delta.sendMessageRecipients.some(
              (recipient) => !parentConversation || !recipient || recipient === parentConversation,
            );
            task.subagentRepliedToCaller = !delta.hasBackgroundableToolCall && repliedToParent;
          }
        }
        if (delta.tokensDelta > 0) {
          task.totalTokens += delta.tokensDelta;
          changed = true;
        }
        if (
          delta.lastToolName &&
          !task.subagentAwaitingWakeup &&
          delta.lastToolName !== task.lastToolName
        ) {
          task.lastToolName = delta.lastToolName;
          changed = true;
        }
        if (delta.summary && !task.subagentAwaitingWakeup && delta.summary !== task.summary) {
          task.summary = delta.summary;
          changed = true;
        }
        if (delta.replyOutput && !task.subagentAwaitingWakeup) {
          task.pendingSubagentReplyOutput = delta.replyOutput;
        }
        if (delta.plannerEnded && !task.subagentAwaitingWakeup && task.subagentRepliedToCaller) {
          subagentCompleted = true;
        }
      }
      if (options?.emitUpdates === false || proc.closed) {
        return { completedNaturally: false };
      }
      if (options?.allowComplete !== false && subagentCompleted && task.status === "running") {
        const replyOutput = task.pendingSubagentReplyOutput;
        const summary =
          task.summary && task.summary !== "Running send_message"
            ? task.summary
            : ((replyOutput ? summarizeAntigravitySubagentResult(replyOutput) : undefined) ??
              task.summary);
        completeBackgroundTask(context, proc, task, {
          status: "completed",
          summary,
          output: replyOutput,
          outputFormat: "markdown",
        });
        if (!options?.settlingTurn && !hasLiveActiveTurn(context, proc) && !proc.closed) {
          const wakeupTurn = yield* deps.openReactiveTurn(context, proc, {
            source: "wakeup_pending_transcript",
          });
          yield* deps.scheduleReactiveTurnSettle(context, proc, wakeupTurn, "wakeup");
        }
        return { completedNaturally: true };
      } else if (changed && !task.subagentAwaitingWakeup && task.status === "running") {
        emitBackgroundTaskProgress(context, proc, task, nowMillis);
      }
      return { completedNaturally: false };
    }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));

  const pollSessionState = (
    context: SessionContext,
    proc: LiveProcess,
    options?: {
      readonly fromReactiveSettle?: boolean;
      readonly settlingTurn?: boolean;
    },
  ): Effect.Effect<{
    readonly sawPlannerToolCalls: boolean;
    readonly completedBackgroundTaskDuringSettle: boolean;
    readonly sawWakeupSystemMessageDuringSettle: boolean;
  }> =>
    proc.pollLock
      .withPermit(
        Effect.gen(function* () {
          const emptyOutcome = {
            sawPlannerToolCalls: false,
            completedBackgroundTaskDuringSettle: false,
            sawWakeupSystemMessageDuringSettle: false,
          } as const;
          if (proc.closed) return emptyOutcome;
          const conversation = proc.sessionId ?? conversationId(context.session.resumeCursor);
          const nowMillis = yield* Clock.currentTimeMillis;
          let batchSawPlannerToolCalls = false;
          let batchLatchedPlannerEnd = false;
          let batchOpenedWakeupTurn = false;
          let batchCompletedTaskDuringSettle = false;
          let batchSawWakeupSystemMessageDuringSettle = false;

          // 1. Read parent transcript incrementally for fallback thoughts AND
          // background task / subagent lifecycle records.
          if (agyHome && conversation) {
            const transcriptPath = antigravityTranscriptPath(path, {
              home: agyHome,
              conversationId: conversation,
            });
            if (proc.transcript.conversation !== conversation) {
              proc.transcript.conversation = conversation;
              proc.transcript.cursor =
                transcriptPath === null
                  ? { offset: 0n, skippingLine: false }
                  : yield* antigravityTranscriptEnd(transcriptPath);
              proc.transcript.seeded = true;
              proc.usageRecordedTranscriptSteps.clear();
            }
            if (transcriptPath !== null) {
              const isInitialTranscriptScan = !proc.transcript.seeded;
              const read = yield* readAntigravityTranscriptLines(
                transcriptPath,
                proc.transcript.cursor,
              );
              proc.transcript.cursor = read.cursor;
              let activeTurn = proc.activeTurn;
              const nextSyntheticTranscriptStep = () =>
                Math.max(
                  proc.lastTranscriptPlannerEndStep,
                  proc.lastTranscriptToolActivityStep,
                  proc.lastTranscriptSystemMessageStep,
                ) + 1;
              const recordToolActivityStep = (step: number | null) => {
                const next = step ?? nextSyntheticTranscriptStep();
                if (next > proc.lastTranscriptToolActivityStep) {
                  proc.lastTranscriptToolActivityStep = next;
                }
              };
              const recordSystemMessageStep = (step: number | null) => {
                if (!proc.activeTurn) {
                  proc.settledTranscriptToolActivityStep = Math.max(
                    proc.settledTranscriptToolActivityStep,
                    proc.lastTranscriptToolActivityStep,
                  );
                  proc.settledTranscriptPlannerEndStep = Math.max(
                    proc.settledTranscriptPlannerEndStep,
                    proc.lastTranscriptPlannerEndStep,
                  );
                }
                const next = step ?? nextSyntheticTranscriptStep();
                if (next > proc.lastTranscriptSystemMessageStep) {
                  proc.lastTranscriptSystemMessageStep = next;
                }
                if (activeTurn?.synthetic) {
                  if (
                    !activeTurn.sawReactiveTriggerSystemMessage &&
                    next > activeTurn.baselineSystemMessageStep
                  ) {
                    activeTurn.sawReactiveTriggerSystemMessage = true;
                    activeTurn.transcriptUsage = null;
                    activeTurn.lastTranscriptStepUsage = null;
                  }
                  activeTurn.plannerEndObserved = false;
                  batchLatchedPlannerEnd = false;
                }
              };

              for (const line of read.lines) {
                if (proc.closed) return emptyOutcome;

                // Fallback thoughts when ACP did not stream `agent_thought_chunk`.
                if (
                  activeTurn &&
                  !activeTurn.interrupted &&
                  !activeTurn.settled &&
                  !activeTurn.streamThinkingSeen
                ) {
                  const thought = parseAntigravityTranscriptThought(line);
                  if (thought !== null && !proc.thoughtSteps.has(thought.stepIndex)) {
                    proc.thoughtSteps.add(thought.stepIndex);
                    emit(
                      antigravityThinkingEvent(
                        {
                          ...base(context.session.threadId, activeTurn.id),
                          ...(thought.createdAt !== null ? { createdAt: thought.createdAt } : {}),
                        },
                        {
                          stepIndex: thought.stepIndex,
                          text: thought.text.slice(0, ANTIGRAVITY_THINKING_MAX_CHARS),
                        },
                      ),
                    );
                  }
                }

                // Background task, subagent, and planner-step events from the parent transcript.
                const bgEvent = parseAntigravityParentTranscriptEvent(line);
                if (!bgEvent) continue;

                if (bgEvent.kind === "task_backgrounded") {
                  recordToolActivityStep(bgEvent.stepIndex);
                  if (proc.taskIdByNativeTaskId.has(bgEvent.nativeTaskId)) continue;
                  // Match an in-flight tool call that hasn't been bound to a native task id yet.
                  let matchedTool: TrackedToolCall | undefined;
                  for (const candidate of proc.inFlightToolCalls.values()) {
                    if (candidate.terminal) continue;
                    const existingTaskId = proc.taskIdByToolCallId.get(candidate.toolCallId);
                    const existingTask = existingTaskId
                      ? proc.backgroundTasks.get(existingTaskId)
                      : undefined;
                    if (existingTask?.nativeTaskId) continue;
                    if (
                      bgEvent.description &&
                      candidate.commandLine &&
                      bgEvent.description.includes(candidate.commandLine)
                    ) {
                      matchedTool = candidate;
                      break;
                    }
                    if (
                      !matchedTool &&
                      (candidate.backgroundKind === "command" ||
                        candidate.backgroundKind === "schedule" ||
                        candidate.backgroundKind === "workflow")
                    ) {
                      matchedTool = candidate;
                    }
                  }
                  if (matchedTool) {
                    promoteToolCallToBackgroundTask(context, proc, matchedTool, {
                      nativeTaskId: bgEvent.nativeTaskId,
                      stepIndex: bgEvent.stepIndex,
                      description: bgEvent.description,
                    });
                  } else {
                    const taskId = antigravityNativeTaskId(bgEvent.nativeTaskId);
                    const isTimer = Boolean(
                      bgEvent.description && /^Timer:|^Cron:/i.test(bgEvent.description),
                    );
                    const kind: AntigravityBackgroundTaskKind = isTimer ? "schedule" : "command";
                    const task: TrackedBackgroundTask = {
                      taskId,
                      kind,
                      taskType: antigravityTaskTypeForKind(kind),
                      title: bgEvent.description ?? "Background task",
                      status: "running",
                      startedAtMillis: nowMillis,
                      nativeTaskId: bgEvent.nativeTaskId,
                      stepIndex: bgEvent.stepIndex,
                      toolUses: 0,
                      totalTokens: 0,
                      logSize: null,
                      tail: "",
                      publishedAtMillis: 0,
                    };
                    proc.backgroundTasks.set(taskId, task);
                    proc.taskIdByNativeTaskId.set(bgEvent.nativeTaskId, taskId);
                    announceBackgroundTaskStarted(context, proc, task);
                  }
                  continue;
                }

                if (bgEvent.kind === "task_progress") {
                  recordSystemMessageStep(bgEvent.stepIndex);
                  const taskId = proc.taskIdByNativeTaskId.get(bgEvent.nativeTaskId);
                  const task = taskId ? proc.backgroundTasks.get(taskId) : undefined;
                  if (
                    task &&
                    task.status === "running" &&
                    (bgEvent.summary || bgEvent.fullOutput)
                  ) {
                    if (bgEvent.summary) {
                      task.summary = bgEvent.summary;
                    }
                    emitBackgroundTaskProgress(context, proc, task, nowMillis, {
                      output: bgEvent.fullOutput,
                      outputFormat: "plain",
                    });
                  }
                  continue;
                }

                if (bgEvent.kind === "task_finished") {
                  recordSystemMessageStep(bgEvent.stepIndex);
                  const taskId = proc.taskIdByNativeTaskId.get(bgEvent.nativeTaskId);
                  const task = taskId ? proc.backgroundTasks.get(taskId) : undefined;
                  let completedNaturally = false;
                  if (task && task.status === "running") {
                    completeBackgroundTask(context, proc, task, {
                      status: bgEvent.failed ? "failed" : "completed",
                      summary: bgEvent.summary,
                      output: bgEvent.fullOutput,
                      outputFormat: "plain",
                    });
                    completedNaturally = true;
                  }
                  activeTurn = proc.activeTurn;
                  if (completedNaturally && !proc.closed) {
                    if (options?.settlingTurn) {
                      batchCompletedTaskDuringSettle = true;
                      batchSawWakeupSystemMessageDuringSettle = true;
                    } else if (!isInitialTranscriptScan && !hasLiveActiveTurn(context, proc)) {
                      activeTurn = yield* deps.openReactiveTurn(context, proc, {
                        source: "wakeup_transcript",
                      });
                      batchOpenedWakeupTurn = true;
                    } else if (
                      !isInitialTranscriptScan &&
                      activeTurn &&
                      !activeTurn.settled &&
                      !activeTurn.interrupted
                    ) {
                      activeTurn.completedBackgroundTaskDuringTurn = true;
                      activeTurn.sawWakeupSystemMessageDuringTurn = true;
                    }
                  }
                  continue;
                }

                if (bgEvent.kind === "subagent_created") {
                  recordToolActivityStep(bgEvent.stepIndex);
                  if (proc.backgroundTasks.has(antigravitySubagentTaskId(bgEvent.conversationId))) {
                    continue;
                  }
                  const pending = proc.pendingSubagentSpawns.shift();
                  startOrReviveSubagentTask(context, proc, {
                    conversationId: bgEvent.conversationId,
                    title: pending?.title,
                    startedAtMillis: pending?.startedAtMillis ?? nowMillis,
                  });
                  continue;
                }

                if (bgEvent.kind === "subagent_message") {
                  recordSystemMessageStep(bgEvent.stepIndex);
                  const taskId = antigravitySubagentTaskId(bgEvent.conversationId);
                  const task = proc.backgroundTasks.get(taskId);
                  let completedNaturally = false;
                  if (!task) {
                    // Transcript on disk can beat ACP stdout's `invoke_subagent` tool_call_update;
                    // buffer the completion so `startOrReviveSubagentTask` applies it immediately.
                    proc.pendingSubagentCompletions.set(bgEvent.conversationId, {
                      summary: bgEvent.summary,
                      fullOutput: bgEvent.fullOutput,
                      stepIndex: bgEvent.stepIndex,
                    });
                    continue;
                  }
                  if (task.status === "running") {
                    yield* drainSubagentTranscript(context, proc, task, nowMillis, {
                      emitUpdates: false,
                      allowComplete: false,
                    });
                    // Re-check live state after async transcript I/O in case `stopTask`,
                    // `interruptTurn`, or `manage_subagents` stopped the task during the yield.
                    if (!proc.closed && task.status === "running") {
                      completeBackgroundTask(context, proc, task, {
                        status: "completed",
                        summary: bgEvent.summary,
                        output: bgEvent.fullOutput,
                        outputFormat: "markdown",
                      });
                      completedNaturally = true;
                    }
                  }
                  activeTurn = proc.activeTurn;
                  if (completedNaturally && !proc.closed) {
                    if (options?.settlingTurn) {
                      batchCompletedTaskDuringSettle = true;
                      batchSawWakeupSystemMessageDuringSettle = true;
                    } else if (!isInitialTranscriptScan && !hasLiveActiveTurn(context, proc)) {
                      activeTurn = yield* deps.openReactiveTurn(context, proc, {
                        source: "wakeup_transcript",
                      });
                      batchOpenedWakeupTurn = true;
                    } else if (
                      !isInitialTranscriptScan &&
                      activeTurn &&
                      !activeTurn.settled &&
                      !activeTurn.interrupted
                    ) {
                      activeTurn.completedBackgroundTaskDuringTurn = true;
                      activeTurn.sawWakeupSystemMessageDuringTurn = true;
                    }
                  }
                  continue;
                }

                if (bgEvent.kind === "system_message") {
                  recordSystemMessageStep(bgEvent.stepIndex);
                  continue;
                }

                if (bgEvent.kind === "tool_result") {
                  recordToolActivityStep(bgEvent.stepIndex);
                  continue;
                }

                if (bgEvent.kind === "planner_response") {
                  if (options?.settlingTurn) {
                    // The settling turn already ran a planner step after any earlier
                    // completion in this batch, so it has already accounted for it.
                    batchCompletedTaskDuringSettle = false;
                    batchSawWakeupSystemMessageDuringSettle = false;
                  }
                  if (activeTurn && !activeTurn.settled && !activeTurn.interrupted) {
                    activeTurn.completedBackgroundTaskDuringTurn = false;
                    activeTurn.sawWakeupSystemMessageDuringTurn = false;
                  }
                  if (bgEvent.usage !== null) {
                    const alreadyRecordedStep =
                      bgEvent.stepIndex !== null &&
                      proc.usageRecordedTranscriptSteps.has(bgEvent.stepIndex);
                    if (!alreadyRecordedStep) {
                      const stepCreatedAtMillis =
                        bgEvent.createdAt !== null ? Date.parse(bgEvent.createdAt) : Number.NaN;
                      const baselineStep = activeTurn
                        ? Math.max(
                            activeTurn.baselineToolActivityStep,
                            activeTurn.baselinePlannerEndStep,
                            activeTurn.baselineSystemMessageStep,
                          )
                        : -1;
                      const belongsToActiveTurn =
                        activeTurn !== undefined &&
                        !activeTurn.settled &&
                        (!activeTurn.synthetic ||
                          activeTurn.sawReactiveTriggerSystemMessage ||
                          activeTurn.toolCallsSeen > 0) &&
                        (bgEvent.stepIndex === null || bgEvent.stepIndex > baselineStep) &&
                        (!isInitialTranscriptScan ||
                          (Number.isFinite(stepCreatedAtMillis) &&
                            stepCreatedAtMillis >= activeTurn.startedAtMillis - 5_000));
                      if (bgEvent.stepIndex !== null) {
                        proc.usageRecordedTranscriptSteps.add(bgEvent.stepIndex);
                      }
                      if (belongsToActiveTurn && activeTurn) {
                        activeTurn.transcriptUsage = sumAntigravityAcpUsage(
                          activeTurn.transcriptUsage,
                          bgEvent.usage,
                        );
                        activeTurn.lastTranscriptStepUsage = bgEvent.usage;
                      }
                    }
                  }
                  if (bgEvent.hasToolCalls) {
                    recordToolActivityStep(bgEvent.stepIndex);
                    if (
                      activeTurn &&
                      activeTurn.synthetic &&
                      activeTurn.promptsInFlight === 0 &&
                      !activeTurn.settled &&
                      !activeTurn.interrupted
                    ) {
                      activeTurn.plannerEndObserved = false;
                      batchLatchedPlannerEnd = false;
                      batchSawPlannerToolCalls = true;
                    }
                  } else {
                    const plannerStep = bgEvent.stepIndex ?? nextSyntheticTranscriptStep();
                    if (plannerStep > proc.lastTranscriptPlannerEndStep) {
                      proc.lastTranscriptPlannerEndStep = plannerStep;
                    }
                    if (
                      activeTurn &&
                      activeTurn.synthetic &&
                      activeTurn.promptsInFlight === 0 &&
                      !activeTurn.settled &&
                      !activeTurn.interrupted &&
                      hasObservedCurrentTurnPlannerEnd(proc, activeTurn)
                    ) {
                      activeTurn.plannerEndObserved = true;
                      batchLatchedPlannerEnd = true;
                      batchSawPlannerToolCalls = false;
                    }
                  }
                }
              }

              if (
                activeTurn &&
                !proc.closed &&
                proc.activeTurn === activeTurn &&
                activeTurn.synthetic &&
                activeTurn.promptsInFlight === 0 &&
                !activeTurn.settled &&
                !activeTurn.interrupted &&
                !activeTurn.plannerEndObserved &&
                !batchSawPlannerToolCalls &&
                hasObservedCurrentTurnPlannerEnd(proc, activeTurn)
              ) {
                activeTurn.plannerEndObserved = true;
                batchLatchedPlannerEnd = true;
              }

              if (
                !options?.fromReactiveSettle &&
                activeTurn &&
                !proc.closed &&
                proc.activeTurn === activeTurn &&
                activeTurn.synthetic &&
                activeTurn.promptsInFlight === 0 &&
                !activeTurn.settled &&
                !activeTurn.interrupted
              ) {
                if (batchLatchedPlannerEnd) {
                  if (
                    !hasPendingInteractions(context) &&
                    !hasOpenForegroundToolCalls(proc, activeTurn.id)
                  ) {
                    yield* deps.scheduleReactiveTurnSettle(
                      context,
                      proc,
                      activeTurn,
                      "planner_end",
                    );
                  }
                } else if (batchSawPlannerToolCalls) {
                  yield* deps.scheduleReactiveTurnSettle(context, proc, activeTurn, "thought");
                } else if (batchOpenedWakeupTurn) {
                  yield* deps.scheduleReactiveTurnSettle(context, proc, activeTurn, "wakeup");
                }
              }
            }
          }

          // 2. Tail live task logs for running commands (both foreground work-log rows
          // and background task progress summaries).
          if (agyHome && conversation) {
            const activeCommands = [...proc.inFlightToolCalls.values()].filter(
              (entry) => !entry.terminal && entry.runningCommandRow !== undefined,
            );
            if (activeCommands.length === 1) {
              const onlyCommand = activeCommands[0];
              if (onlyCommand && onlyCommand.stepIndex === null) {
                const samplePath = antigravityTaskLogPath(path, {
                  home: agyHome,
                  conversationId: conversation,
                  stepIndex: 0,
                });
                if (samplePath !== null) {
                  const tasksDir = path.dirname(samplePath);
                  const entries = yield* fileSystem
                    .readDirectory(tasksDir)
                    .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
                  let matchedStep: number | null = null;
                  let matchedName: string | null = null;
                  for (const entry of entries) {
                    if (context.claimedTaskLogs.has(entry)) continue;
                    const match = TASK_LOG_NAME_PATTERN.exec(entry);
                    if (!match) continue;
                    const step = Number(match[1]);
                    if (
                      Number.isSafeInteger(step) &&
                      (matchedStep === null || step > matchedStep)
                    ) {
                      matchedStep = step;
                      matchedName = entry;
                    }
                  }
                  if (matchedStep !== null && matchedName !== null) {
                    context.claimedTaskLogs.add(matchedName);
                    onlyCommand.stepIndex = matchedStep;
                    const linkedTaskId = proc.taskIdByToolCallId.get(onlyCommand.toolCallId);
                    const linkedTask = linkedTaskId
                      ? proc.backgroundTasks.get(linkedTaskId)
                      : undefined;
                    if (linkedTask && linkedTask.stepIndex === null) {
                      linkedTask.stepIndex = matchedStep;
                    }
                  }
                }
              }
            }

            for (const command of activeCommands) {
              if (command.stepIndex === null || !command.runningCommandRow) continue;
              const interval = antigravityLiveOutputIntervalMillis(
                nowMillis - command.startedAtMillis,
              );
              if (nowMillis - command.publishedAtMillis < interval) continue;
              const logPath = antigravityTaskLogPath(path, {
                home: agyHome,
                conversationId: conversation,
                stepIndex: command.stepIndex,
              });
              if (logPath === null) continue;
              const read = yield* readAntigravityTaskLogTail(logPath, command.logSize);
              if (read === null) continue;
              command.logSize = read.size;
              if (read.tail.length === 0 || read.tail === command.tail) continue;
              if (proc.closed || command.terminal) continue;
              command.tail = read.tail;
              command.publishedAtMillis = nowMillis;
              const latestLine =
                read.tail.slice(read.tail.lastIndexOf("\n") + 1).trim() || read.tail;
              const data = Predicate.isObject(command.runningCommandRow.payload.data)
                ? command.runningCommandRow.payload.data
                : {};
              emit({
                ...command.runningCommandRow,
                payload: {
                  ...command.runningCommandRow.payload,
                  detail: latestLine,
                  data: { ...data, output: read.tail, live: true },
                },
              });
              const linkedTaskId = proc.taskIdByToolCallId.get(command.toolCallId);
              const linkedTask = linkedTaskId ? proc.backgroundTasks.get(linkedTaskId) : undefined;
              if (linkedTask && linkedTask.status === "running") {
                linkedTask.summary = latestLine;
                linkedTask.logSize = read.size;
                linkedTask.tail = read.tail;
                linkedTask.publishedAtMillis = nowMillis;
                emitBackgroundTaskProgress(context, proc, linkedTask, nowMillis);
              }
            }
          }

          // 3. Poll running subagents' own transcripts for live tool uses, tokens, and status.
          if (agyHome) {
            for (const task of proc.backgroundTasks.values()) {
              if (
                task.status !== "running" ||
                task.kind !== "subagent" ||
                !task.subagentConversationId
              ) {
                continue;
              }
              const drainOutcome = yield* drainSubagentTranscript(context, proc, task, nowMillis, {
                emitUpdates: true,
                allowComplete: true,
                ...(options?.settlingTurn ? { settlingTurn: true } : {}),
              });
              if (drainOutcome.completedNaturally) {
                if (options?.settlingTurn) {
                  batchCompletedTaskDuringSettle = true;
                } else if (
                  proc.activeTurn &&
                  !proc.activeTurn.settled &&
                  !proc.activeTurn.interrupted
                ) {
                  proc.activeTurn.completedBackgroundTaskDuringTurn = true;
                }
              }
            }
          }

          return {
            sawPlannerToolCalls: batchSawPlannerToolCalls,
            completedBackgroundTaskDuringSettle: batchCompletedTaskDuringSettle,
            sawWakeupSystemMessageDuringSettle: batchSawWakeupSystemMessageDuringSettle,
          };
        }),
      )
      .pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));

  /**
   * Tells the turn watchdog AGY is alive while its turn waits on a background
   * command that prints nothing. Transient: `tool.progress` is never stored.
   * Only while the `agy` process is up and the turn is still open.
   */
  const emitBackgroundLivenessHeartbeat = (
    context: SessionContext,
    proc: LiveProcess,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const turn = proc.activeTurn;
      if (proc.closed || proc.closing || !turn || turn.settled || turn.interrupted) return;
      const nowMillis = yield* Clock.currentTimeMillis;
      const task = antigravityLivenessHeartbeatTask(proc.backgroundTasks.values(), {
        nowMillis,
        lastHeartbeatAtMillis: proc.livenessHeartbeatAtMillis,
      });
      if (task === null) return;
      proc.livenessHeartbeatAtMillis = nowMillis;
      emit({
        ...base(context.session.threadId, turn.id),
        type: "tool.progress",
        payload: {
          toolUseId: task.toolCallId ?? task.taskId,
          toolName: task.taskType,
          elapsedSeconds: Math.floor((nowMillis - task.startedAtMillis) / 1000),
        },
      });
    });

  const ensureSessionPoller = (context: SessionContext, proc: LiveProcess): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (proc.closed || proc.pollerFiber !== undefined) return;
      proc.pollerFiber = yield* Effect.gen(function* () {
        while (
          !proc.closed &&
          (proc.activeTurn !== undefined || countRunningBackgroundTasks(proc) > 0)
        ) {
          yield* pollSessionState(context, proc);
          config.onPollComplete?.();
          if (proc.closed || (!proc.activeTurn && countRunningBackgroundTasks(proc) === 0)) {
            break;
          }
          yield* emitBackgroundLivenessHeartbeat(context, proc);
          yield* Effect.sleep(liveOutputPollDuration);
        }
        if (
          proc.recycleAfterIdle &&
          !proc.closed &&
          !hasLiveActiveTurn(context, proc) &&
          countRunningBackgroundTasks(proc) === 0
        ) {
          yield* deps
            .closeIdleProcessForRecycle(context, proc)
            .pipe(Effect.ignore, Effect.forkIn(scope));
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            proc.pollerFiber = undefined;
          }),
        ),
        Effect.forkIn(proc.scope),
      );
    });

  return {
    announceBackgroundTaskStarted,
    emitBackgroundTaskProgress,
    completeBackgroundTask,
    stopAllRunningBackgroundTasks,
    promoteToolCallToBackgroundTask,
    promoteInFlightBackgroundableTools,
    startOrReviveSubagentTask,
    drainSubagentTranscript,
    pollSessionState,
    emitBackgroundLivenessHeartbeat,
    ensureSessionPoller,
  };
}

export type BackgroundPolling = ReturnType<typeof makeBackgroundPolling>;
