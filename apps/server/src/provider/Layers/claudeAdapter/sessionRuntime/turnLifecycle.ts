/**
 * Turn completion, adapter-initiated compaction lifecycle, session teardown,
 * and SDK stream exit handling for the Claude Agent adapter.
 *
 * @module claudeAdapter/sessionRuntime/turnLifecycle
 */
import {
  type SDKMessage,
  type SDKResultMessage,
  type SpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type EventId,
  type ProviderRuntimeEvent,
  type ProviderRuntimeTurnStatus,
  RuntimeTaskId,
  type ThreadId,
  type ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

import {
  forceTerminateSpawnedClaudeProcess,
  isSpawnedProcessAlive,
  requestGracefulStopSpawnedClaudeProcess,
} from "../../../claudeProcessGroup.ts";
import { claudeTurnUsage } from "../../../claudeTurnUsage.ts";
import { ProviderAdapterProcessError, ProviderAdapterRequestError } from "../../../Errors.ts";
import { isProcessShuttingDown } from "../../../processShutdown.ts";
import {
  claudeTotalProcessedTokens,
  claudeUsageInputTokens,
  claudeUsageOutputTokens,
  lastClaudeUsageIteration,
  maxClaudeContextWindowFromModelUsage,
  normalizeClaudeActiveTokenUsage,
} from "../../ClaudeTokenUsage.ts";
import {
  asCanonicalTurnId,
  asRuntimeItemId,
  asRuntimeRequestId,
  causeMessages,
  classifyClaudeStreamFailure,
  isClaudeInterruptedCause,
  isClaudeTransportTeardownMessage,
  nativeProviderRefs,
  toMessage,
} from "../messageHelpers.ts";
import {
  clearAllTrackedBackgroundTasks,
  type ClaudeCompactionStep,
  type ClaudeSessionContext,
  PROVIDER,
} from "../types.ts";
import type { ClaudeRuntimeEmitters } from "./runtimeEmitters.ts";

const CLAUDE_STOP_TASKS_TIMEOUT = Duration.millis(1_500);
const CLAUDE_PROCESS_EXIT_GRACE = Duration.millis(1_000);

const waitForSpawnedProcessExit = (proc: SpawnedProcess): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    if (!isSpawnedProcessAlive(proc)) {
      resume(Effect.void);
      return;
    }
    const onExit = () => resume(Effect.void);
    const emitter = proc as SpawnedProcess & {
      readonly off?: (event: "exit", listener: () => void) => void;
      readonly removeListener?: (event: "exit", listener: () => void) => void;
    };
    proc.on("exit", onExit);
    if (!isSpawnedProcessAlive(proc)) {
      if (emitter.off) emitter.off("exit", onExit);
      else emitter.removeListener?.("exit", onExit);
      resume(Effect.void);
      return;
    }
    return Effect.sync(() => {
      if (emitter.off) emitter.off("exit", onExit);
      else emitter.removeListener?.("exit", onExit);
    });
  });

export interface ClaudeTurnLifecycleDeps {
  readonly sessions: Map<ThreadId, ClaudeSessionContext>;
  readonly isStoppingAll: () => boolean;
  readonly nowIso: Effect.Effect<string>;
  readonly makeEventStamp: () => Effect.Effect<
    { readonly eventId: EventId; readonly createdAt: string },
    ProviderAdapterRequestError
  >;
  readonly offerRuntimeEvent: (event: ProviderRuntimeEvent) => Effect.Effect<void>;
  readonly updateResumeCursor: (context: ClaudeSessionContext) => Effect.Effect<void>;
  readonly completeAssistantTextBlock: ClaudeRuntimeEmitters["completeAssistantTextBlock"];
  readonly emitRuntimeError: ClaudeRuntimeEmitters["emitRuntimeError"];
  readonly emitThreadTokenUsage: ClaudeRuntimeEmitters["emitThreadTokenUsage"];
  readonly queryCurrentContextUsage: ClaudeRuntimeEmitters["queryCurrentContextUsage"];
}

export function makeClaudeTurnLifecycle(deps: ClaudeTurnLifecycleDeps) {
  const {
    sessions,
    isStoppingAll,
    nowIso,
    makeEventStamp,
    offerRuntimeEvent,
    updateResumeCursor,
    completeAssistantTextBlock,
    emitRuntimeError,
    emitThreadTokenUsage,
    queryCurrentContextUsage,
  } = deps;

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

    // Best-effort bounded cancellation of open background tasks (monitors,
    // subagents, backgrounded commands) before tearing down the CLI transport.
    const stopTask = context.query.stopTask;
    const openBackgroundTaskIds = Array.from(context.activeBackgroundTaskIds);
    if (stopTask !== undefined && openBackgroundTaskIds.length > 0) {
      yield* Effect.forEach(
        openBackgroundTaskIds,
        (taskId) =>
          Effect.tryPromise({
            try: () => stopTask.call(context.query, taskId),
            catch: (cause) =>
              new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "task/stop",
                detail: toMessage(cause, "Failed to stop Claude background task."),
                cause,
              }),
          }).pipe(
            Effect.catch((error) =>
              Effect.logDebug("claude.stop-session.stop-task-failed", {
                threadId: context.session.threadId,
                taskId,
                cause: error,
              }),
            ),
          ),
        { concurrency: "unbounded", discard: true },
      ).pipe(Effect.timeoutOption(CLAUDE_STOP_TASKS_TIMEOUT), Effect.asVoid);
    }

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

    // Ensure the spawned Claude CLI process tree does not outlive `query.close()`
    // on Windows or POSIX when a background task or watcher keeps it alive.
    const spawnedProcess = context.spawnedProcess;
    if (spawnedProcess !== undefined && isSpawnedProcessAlive(spawnedProcess)) {
      yield* Effect.sync(() => {
        requestGracefulStopSpawnedClaudeProcess(spawnedProcess);
      }).pipe(
        Effect.andThen(
          waitForSpawnedProcessExit(spawnedProcess).pipe(
            Effect.timeoutOption(CLAUDE_PROCESS_EXIT_GRACE),
            Effect.flatMap((exited) =>
              Option.isNone(exited) && isSpawnedProcessAlive(spawnedProcess)
                ? Effect.sync(() => {
                    forceTerminateSpawnedClaudeProcess(spawnedProcess);
                  })
                : Effect.void,
            ),
          ),
        ),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            forceTerminateSpawnedClaudeProcess(spawnedProcess);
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
    if (isStoppingAll() || context.stopped || isProcessShuttingDown()) {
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

  return {
    completeTurn,
    handleCompactionStepMessage,
    stopSessionInternal,
    handleStreamExit,
  };
}

export type ClaudeTurnLifecycle = ReturnType<typeof makeClaudeTurnLifecycle>;
