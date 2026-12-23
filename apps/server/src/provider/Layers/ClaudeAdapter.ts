/**
 * ClaudeAdapterLive - Scoped live implementation for the Claude Agent provider adapter.
 *
 * Wraps `@anthropic-ai/claude-agent-sdk` query sessions behind the generic
 * provider adapter contract and emits canonical runtime events.
 *
 * @module ClaudeAdapterLive
 */
import { type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { type ClaudeSettings, TurnId } from "@t3tools/contracts";
import { chooseAutoEffort } from "@t3tools/shared/autoEffort";
import { IDLE_COMPACTION_MIN_TOKENS } from "@t3tools/shared/idleCompaction";
import {
  getModelSelectionBooleanOptionValue,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { resolveClaudeAutoEffortLevel, type ClaudeAutoEffortState } from "../claudeAutoEffort.ts";
import { type ContextRecoveryReason } from "../contextRecovery.ts";
import { ProviderAdapterRequestError } from "../Errors.ts";
import { type ClaudeAdapterShape } from "../Services/ClaudeAdapter.ts";
import { resolveClaudeApiModelId } from "./ClaudeProvider.ts";
import {
  resolveAutoCompactionTokenThreshold,
  resolveClaudeUsableContextWindow,
  selectedClaudeContextWindow,
} from "./ClaudeTokenUsage.ts";
import {
  buildUserMessage,
  buildUserMessageEffect,
  toRequestError,
} from "./claudeAdapter/messageHelpers.ts";
import { makeClaudeAdapterRuntime } from "./claudeAdapter/sessionRuntime.ts";
import { makeClaudeSessionStartup } from "./claudeAdapter/sessionStartup.ts";
import { makeClaudeStreamEventHandlers } from "./claudeAdapter/streamEventHandlers.ts";
import {
  CLAUDE_COMPACT_COMMAND,
  clearTrackedBackgroundTask,
  type ClaudeAdapterLiveOptions,
  type ClaudeCompactionStep,
  type ClaudeTurnState,
  IDLE_COMPACTION_WAIT,
  type PromptQueueMessageItem,
  PROVIDER,
} from "./claudeAdapter/types.ts";

export {
  CLAUDE_INTERRUPTED_REPLY_NOTE,
  CLAUDE_MONITOR_LIFECYCLE_NOTE,
  CLAUDE_RESUME_PROMPT_NOTE,
  type ClaudeAdapterLiveOptions,
  type ClaudeStreamFailureReason,
} from "./claudeAdapter/types.ts";
export {
  classifyClaudeStreamFailure,
  describeClaudeSubagentStep,
  isClaudeInterruptedResult,
  withClaudeResumeNote,
} from "./claudeAdapter/messageHelpers.ts";

export const makeClaudeAdapter = Effect.fn("makeClaudeAdapter")(function* (
  claudeSettings: ClaudeSettings,
  options?: ClaudeAdapterLiveOptions,
) {
  const runtime = yield* makeClaudeAdapterRuntime(claudeSettings, options);
  const {
    boundInstanceId,
    modelCapabilities,
    fileSystem,
    serverConfig,
    managedNativeEventLogger,
    sessions,
    effortChangeRestartsCache,
    setStoppingAll,
    runtimeEventQueue,
    nowIso,
    randomUUIDv4,
    makeEventStamp,
    offerRuntimeEvent,
    snapshotThread,
    updateResumeCursor,
    completeTurn,
    stopSessionInternal,
    requireSession,
  } = runtime;

  const streamHandlers = makeClaudeStreamEventHandlers(runtime);
  const { startSession, forkSession } = makeClaudeSessionStartup(runtime, streamHandlers);

  const sendTurn: ClaudeAdapterShape["sendTurn"] = Effect.fn("sendTurn")(function* (input, opts) {
    const context = yield* requireSession(input.threadId);
    // A compaction running between turns finishes first. Its result would
    // otherwise be read as this turn's, and stopping this turn would cancel
    // the compaction while the CLI still ran the message queued behind it.
    const betweenTurns = context.compactionStep;
    if (betweenTurns !== undefined && betweenTurns.turnId === undefined) {
      yield* Deferred.await(betweenTurns.done).pipe(Effect.timeoutOption(IDLE_COMPACTION_WAIT));
    }
    // A synthetic turn is the agent working on its own between prompts, so the
    // session reads as running and orchestration asks to steer into it. There
    // is no prompt to join: like any other send, this one closes it and starts
    // the person's turn. Refusing instead left a queued message retrying every
    // second for good, since a synthetic turn an interrupt cannot reach never
    // ends (thread 3eaaae86, 2026-10-11).
    const liveSteerTarget =
      input.liveSteerTarget !== undefined &&
      context.turnState?.synthetic === true &&
      context.turnState.turnId === input.liveSteerTarget.activeTurnId
        ? undefined
        : input.liveSteerTarget;
    const requireExactLiveSteerTarget = () => {
      const target = liveSteerTarget;
      if (target === undefined) return Effect.void;
      const turnState = context.turnState?.synthetic !== true ? context.turnState : undefined;
      if (
        target.providerInstanceId !== boundInstanceId ||
        sessions.get(input.threadId) !== context ||
        context.stopped ||
        context.session.status !== "running" ||
        turnState?.turnId !== target.activeTurnId
      ) {
        return Effect.fail(
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "turn/steer",
            detail: `Live steer target '${target.activeTurnId}' is no longer the active Claude turn for thread '${input.threadId}'.`,
          }),
        );
      }
      return Effect.void;
    };
    yield* requireExactLiveSteerTarget();
    context.tokenOptimizerState.enabled = input.tokenOptimizerEnabled === true;
    const modelSelection =
      input.modelSelection !== undefined && input.modelSelection.instanceId === boundInstanceId
        ? input.modelSelection
        : undefined;
    const fastModeSupported = getProviderOptionDescriptors({
      caps: modelCapabilities(modelSelection?.model),
    }).some((descriptor) => descriptor.type === "boolean" && descriptor.id === "fastMode");
    const selectedFastMode = getModelSelectionBooleanOptionValue(modelSelection, "fastMode");
    const fastMode =
      fastModeSupported && typeof selectedFastMode === "boolean" ? selectedFastMode : undefined;

    // A sendTurn while a real turn is running is a steer: the message is
    // queued into the live SDK agent loop and the work continues as the same
    // turn — no synthetic turn boundary. Stale synthetic turns (from
    // background agent responses between user prompts) are auto-closed
    // instead, so they don't block the user's next turn.
    const steeringTurnState =
      context.turnState && context.turnState.synthetic !== true ? context.turnState : null;
    if (context.turnState && steeringTurnState === null) {
      yield* completeTurn(context, "completed");
    }
    // Compact first when asked to, for a new turn only. A command of the
    // person's own is not held behind another, and a live reading that is
    // already small means something compacted the session in the meantime.
    const compactFirst =
      input.compactBeforeSend === true &&
      steeringTurnState === null &&
      context.compactionStep === undefined &&
      !(input.messageText ?? input.input ?? "").trimStart().startsWith("/") &&
      (context.lastKnownTokenUsage === undefined ||
        context.lastKnownTokenUsage.usedTokens >= IDLE_COMPACTION_MIN_TOKENS);

    if (modelSelection?.model) {
      const apiModelId = resolveClaudeApiModelId(modelSelection);
      if (context.currentApiModelId !== apiModelId) {
        yield* Effect.tryPromise({
          try: () => context.query.setModel(apiModelId),
          catch: (cause) => toRequestError(input.threadId, "turn/setModel", cause),
        });
        context.currentApiModelId = apiModelId;
      }
      context.session = {
        ...context.session,
        model: modelSelection.model,
      };
    }

    const selectedAutoCompactionBaseWindow = resolveClaudeUsableContextWindow(
      selectedClaudeContextWindow(modelSelection),
    );
    if (selectedAutoCompactionBaseWindow !== undefined) {
      context.autoCompactionBaseWindow = selectedAutoCompactionBaseWindow;
    }
    const autoCompactWindow = resolveAutoCompactionTokenThreshold({
      maxTokens:
        context.autoCompactionBaseWindow ??
        context.lastKnownTokenUsage?.maxTokens ??
        context.lastKnownContextWindow,
      thresholdPercentage: input.autoCompactionThresholdPercentage,
    });
    // Auto effort: pick this message's level. A message steered into a running
    // turn is left out, since the provider cannot change level mid-turn.
    const autoEffort = steeringTurnState === null ? context.autoEffort : undefined;
    let nextEffortLevel: ClaudeAutoEffortState["level"] | undefined;
    if (autoEffort) {
      const choice = chooseAutoEffort({
        // What the person wrote. `input` also carries agent rules, side-chat
        // context and host tool text, which once read as a long, hard request
        // on every turn and put a custom agent on Extra High for good.
        text: input.messageText ?? input.input ?? "",
        attachmentCount: input.attachments?.length,
        interactionMode: input.interactionMode,
        previous: autoEffort.workLevel,
        requested: autoEffort.requested,
      });
      if (choice.newWork) autoEffort.requested = undefined;
      const changeKeepsCache =
        context.tokenOptimizerState.perMessageEffort === true &&
        !effortChangeRestartsCache.has(context.currentApiModelId ?? "");
      const level = resolveClaudeAutoEffortLevel({
        current: autoEffort.level,
        wanted: choice.level,
        changeKeepsCache,
        lastPrompt: autoEffort.lastPrompt,
        resumed: autoEffort.resumed,
        nowMs: yield* Clock.currentTimeMillis,
      });
      // A brief aside leaves the work in hand at its own level.
      if (choice.reason !== "brief") autoEffort.workLevel = level;
      if (level !== autoEffort.level) {
        nextEffortLevel = level;
        autoEffort.switchedAfter = autoEffort.lastPrompt;
      }
      yield* Effect.logInfo("claude.auto-effort.turn", {
        threadId: input.threadId,
        level,
        previous: autoEffort.level,
        wanted: choice.level,
        reason: choice.reason,
        changeKeepsCache,
      });
      autoEffort.level = level;
    }
    const nextFlagSettings = {
      ...(fastMode !== undefined ? { fastMode } : {}),
      ...(autoCompactWindow !== undefined
        ? {
            autoCompactEnabled: true,
            autoCompactWindow,
          }
        : {}),
      ...(nextEffortLevel !== undefined ? { effortLevel: nextEffortLevel } : {}),
    };
    if (Object.keys(nextFlagSettings).length > 0) {
      yield* Effect.tryPromise({
        try: () => context.query.applyFlagSettings(nextFlagSettings),
        catch: (cause) => toRequestError(input.threadId, "turn/applyFlagSettings", cause),
      });
    }

    // Apply interaction mode by switching the SDK's permission mode.
    // "plan" maps directly to the SDK's "plan" permission mode;
    // "default" restores the session's original permission mode.
    // When interactionMode is absent we leave the current mode unchanged.
    if (input.interactionMode === "plan") {
      yield* Effect.tryPromise({
        try: () => context.query.setPermissionMode("plan"),
        catch: (cause) => toRequestError(input.threadId, "turn/setPermissionMode", cause),
      });
    } else if (input.interactionMode === "default") {
      yield* Effect.tryPromise({
        try: () => context.query.setPermissionMode(context.basePermissionMode ?? "default"),
        catch: (cause) => toRequestError(input.threadId, "turn/setPermissionMode", cause),
      });
    }

    const turnId = steeringTurnState?.turnId ?? TurnId.make(yield* randomUUIDv4);
    context.tokenOptimizerState.activeTurnId = turnId;
    if (steeringTurnState === null) {
      const turnState: ClaudeTurnState = {
        turnId,
        startedAt: yield* nowIso,
        items: [],
        assistantTextBlocks: new Map(),
        assistantTextBlockOrder: [],
        capturedProposedPlanKeys: new Set(),
        nextSyntheticAssistantBlockIndex: -1,
      };

      const updatedAt = yield* nowIso;
      context.lastOverloadRetry = undefined;
      context.lastApiError = undefined;
      context.turnState = turnState;
      const { lastError: _clearedLastError, ...sessionWithoutLastError } = context.session;
      context.session = {
        ...sessionWithoutLastError,
        status: "running",
        activeTurnId: turnId,
        updatedAt,
      };

      const turnStartedStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "turn.started",
        eventId: turnStartedStamp.eventId,
        provider: PROVIDER,
        createdAt: turnStartedStamp.createdAt,
        threadId: context.session.threadId,
        turnId,
        payload: {
          ...(modelSelection?.model ? { model: modelSelection.model } : {}),
          ...(autoEffort ? { effort: autoEffort.level } : {}),
        },
        providerRefs: {},
      });
    }

    // Consumed rather than read: the reminder belongs on the first prompt after
    // the loss of context, not on every prompt thereafter.
    const buildMessage = (contextRecovery: ContextRecoveryReason | undefined) =>
      buildUserMessageEffect(input, {
        fileSystem,
        attachmentsDir: serverConfig.attachmentsDir,
        boundInstanceId,
        ...(contextRecovery !== undefined ? { contextRecovery } : {}),
      });
    // Behind a compaction the message is built when the compaction is over,
    // so that it can say the history is now a summary.
    let message: SDKUserMessage | undefined;
    if (!compactFirst) {
      const contextRecovery = context.pendingContextRecovery;
      context.pendingContextRecovery = undefined;
      message = yield* buildMessage(contextRecovery);
    }

    // Model/mode updates and attachment reads above can yield. Re-check at the
    // final queue boundary so a completed turn or successor cannot inherit a
    // steer that orchestration targeted at its predecessor.
    yield* requireExactLiveSteerTarget();
    const stoppedBeforeQueue = new ProviderAdapterRequestError({
      provider: PROVIDER,
      method: liveSteerTarget === undefined ? "session/prompt" : "turn/steer",
      detail: `Claude session for thread '${input.threadId}' stopped before queued input reached the SDK.`,
    });
    if (context.stopped) {
      return yield* stoppedBeforeQueue;
    }
    const promptAcceptance =
      liveSteerTarget !== undefined || input.messageId !== undefined
        ? yield* Deferred.make<void, ProviderAdapterRequestError>()
        : undefined;
    if (promptAcceptance !== undefined) {
      context.pendingPromptAcceptances.add(promptAcceptance);
    }
    const queueItem = (built: SDKUserMessage): PromptQueueMessageItem => ({
      type: "message",
      turnId,
      message: built,
      ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
      ...(liveSteerTarget !== undefined ? { liveSteerTarget } : {}),
      ...(promptAcceptance !== undefined ? { acceptance: promptAcceptance } : {}),
    });
    const compacting = context.compactionStep;
    let queued: boolean;
    if (message === undefined) {
      const step: ClaudeCompactionStep = {
        reason: "onReturn",
        turnId,
        first: (contextRecovery) => buildMessage(contextRecovery).pipe(Effect.map(queueItem)),
        firstAcceptance: promptAcceptance,
        held: [],
        done: yield* Deferred.make<boolean>(),
        compacted: false,
        ended: false,
        cancelled: false,
      };
      context.compactionStep = step;
      yield* Effect.logInfo("claude.idle-compaction.started", {
        threadId: input.threadId,
        reason: step.reason,
      });
      queued = yield* Queue.offer(context.promptQueue, {
        type: "message",
        turnId,
        message: buildUserMessage({
          sdkContent: [{ type: "text", text: CLAUDE_COMPACT_COMMAND }],
        }),
      });
      if (!queued) context.compactionStep = undefined;
    } else if (compacting !== undefined && compacting.turnId !== undefined) {
      // Sent into a turn that is still compacting: it follows the message the
      // turn was started for, once the compaction is over.
      compacting.held.push(queueItem(message));
      queued = true;
    } else {
      queued = yield* Queue.offer(context.promptQueue, queueItem(message)).pipe(
        Effect.mapError((cause) => toRequestError(input.threadId, "turn/start", cause)),
        Effect.tapError(() =>
          Effect.sync(() => {
            if (promptAcceptance !== undefined) {
              context.pendingPromptAcceptances.delete(promptAcceptance);
            }
          }),
        ),
      );
    }
    // A stopped session's queue refuses the offer without failing it, and
    // nothing would ever settle this acceptance. Awaiting it anyway hung the
    // send for good, and with a steer it held the thread's steer lane: every
    // later message waited for the turn to end, for hours, across restarts.
    if (!queued) {
      if (promptAcceptance !== undefined) {
        context.pendingPromptAcceptances.delete(promptAcceptance);
      }
      return yield* stoppedBeforeQueue;
    }
    if (promptAcceptance !== undefined) {
      yield* Deferred.await(promptAcceptance).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            context.pendingPromptAcceptances.delete(promptAcceptance);
          }),
        ),
      );
    }
    // The SDK has taken the prompt into its agent loop. A steer's caller holds
    // the thread's steer order until this point and no longer, so the next
    // message does not wait on this one's delivery bookkeeping.
    yield* opts?.onNativeDispatch ?? Effect.void;

    return {
      threadId: context.session.threadId,
      turnId,
      ...(context.session.resumeCursor !== undefined
        ? { resumeCursor: context.session.resumeCursor }
        : {}),
    };
  });

  const interruptTurn: ClaudeAdapterShape["interruptTurn"] = Effect.fn("interruptTurn")(
    function* (threadId, _turnId) {
      const context = yield* requireSession(threadId);
      // Stopping a turn that is still compacting cancels the compaction, and
      // the message held behind it must not then be sent.
      if (context.compactionStep !== undefined) context.compactionStep.cancelled = true;
      yield* Effect.tryPromise({
        try: () => context.query.interrupt(),
        catch: (cause) => toRequestError(threadId, "turn/interrupt", cause),
      });
    },
  );

  /**
   * Compacts an idle session's history between turns, so that the next
   * message does not re-read all of it once the prompt cache has lapsed.
   * Resolves true when Claude Code compacted it.
   */
  const compactIdleSession: NonNullable<ClaudeAdapterShape["compactIdleSession"]> = Effect.fn(
    "compactIdleSession",
  )(function* (threadId) {
    const context = yield* requireSession(threadId);
    if (
      context.stopped ||
      context.turnState !== undefined ||
      context.compactionStep !== undefined ||
      context.pendingApprovals.size > 0 ||
      context.pendingUserInputs.size > 0 ||
      context.activeBackgroundTaskIds.size > 0
    ) {
      return false;
    }
    const step: ClaudeCompactionStep = {
      reason: "beforeCacheExpires",
      turnId: undefined,
      first: undefined,
      firstAcceptance: undefined,
      held: [],
      done: yield* Deferred.make<boolean>(),
      compacted: false,
      ended: false,
      cancelled: false,
    };
    context.compactionStep = step;
    yield* Effect.logInfo("claude.idle-compaction.started", { threadId, reason: step.reason });
    const queued = yield* Queue.offer(context.promptQueue, {
      type: "message",
      // No turn is running. The id only labels the queue item.
      turnId: TurnId.make(yield* randomUUIDv4),
      message: buildUserMessage({ sdkContent: [{ type: "text", text: CLAUDE_COMPACT_COMMAND }] }),
    });
    if (!queued) {
      context.compactionStep = undefined;
      return false;
    }
    const compacted = yield* Deferred.await(step.done).pipe(
      Effect.timeoutOption(IDLE_COMPACTION_WAIT),
    );
    if (Option.isSome(compacted)) return compacted.value;
    // Still running after the wait: cancel it. Its result clears the step.
    step.cancelled = true;
    yield* Effect.tryPromise({
      try: () => context.query.interrupt(),
      catch: (cause) => toRequestError(threadId, "turn/interrupt", cause),
    }).pipe(Effect.ignore);
    return false;
  });

  /**
   * Kill one background task or sub-agent without touching the turn.
   *
   * The CLI owns the process, so this is the only channel that can actually
   * reach it — the task panel's dismiss control only ever hid the row, which
   * left a runaway task running with nothing the user could do about it.
   */
  const stopTask: NonNullable<ClaudeAdapterShape["stopTask"]> = Effect.fn("stopTask")(
    function* (threadId, taskId) {
      const context = yield* requireSession(threadId);
      const stop = context.query.stopTask;
      if (stop === undefined) {
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "task/stop",
          detail: "This Claude session does not support stopping individual tasks.",
        });
      }
      yield* Effect.tryPromise({
        try: () => stop.call(context.query, taskId),
        catch: (cause) => toRequestError(threadId, "task/stop", cause),
      });
      clearTrackedBackgroundTask(context, taskId);
    },
  );

  const readThread: ClaudeAdapterShape["readThread"] = Effect.fn("readThread")(
    function* (threadId) {
      const context = yield* requireSession(threadId);
      return yield* snapshotThread(context);
    },
  );

  const rollbackThread: ClaudeAdapterShape["rollbackThread"] = Effect.fn("rollbackThread")(
    function* (threadId, numTurns) {
      const context = yield* requireSession(threadId);
      const nextLength = Math.max(0, context.turns.length - numTurns);
      context.turns.splice(nextLength);
      yield* updateResumeCursor(context);
      return yield* snapshotThread(context);
    },
  );

  const respondToRequest: ClaudeAdapterShape["respondToRequest"] = Effect.fn("respondToRequest")(
    function* (threadId, requestId, decision) {
      const context = yield* requireSession(threadId);
      const pending = context.pendingApprovals.get(requestId);
      if (!pending) {
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "item/requestApproval/decision",
          detail: `Unknown pending approval request: ${requestId}`,
        });
      }

      context.pendingApprovals.delete(requestId);
      yield* Deferred.succeed(pending.decision, decision);
    },
  );

  const respondToUserInput: ClaudeAdapterShape["respondToUserInput"] = Effect.fn(
    "respondToUserInput",
  )(function* (threadId, requestId, answers, options) {
    const context = yield* requireSession(threadId);
    const pending = context.pendingUserInputs.get(requestId);
    if (!pending) {
      return yield* new ProviderAdapterRequestError({
        provider: PROVIDER,
        method: "item/tool/respondToUserInput",
        detail: `Unknown pending user-input request: ${requestId}`,
      });
    }

    context.pendingUserInputs.delete(requestId);
    yield* Deferred.succeed(pending.reply, { answers, automatic: options?.automatic });
  });

  const stopSession: ClaudeAdapterShape["stopSession"] = Effect.fn("stopSession")(
    function* (threadId) {
      const context = yield* requireSession(threadId);
      yield* stopSessionInternal(context, {
        emitExitEvent: true,
      });
    },
  );

  const listSessions: ClaudeAdapterShape["listSessions"] = () =>
    Effect.sync(() =>
      Array.from(sessions.values(), ({ session, activeBackgroundTaskIds }) => ({
        ...session,
        activeBackgroundTaskCount: activeBackgroundTaskIds.size,
      })),
    );

  const hasSession: ClaudeAdapterShape["hasSession"] = (threadId) =>
    Effect.sync(() => {
      const context = sessions.get(threadId);
      return context !== undefined && !context.stopped;
    });

  const stopAllInternal = Effect.fn("ClaudeAdapter.stopAllInternal")(function* (
    emitExitEvent: boolean,
  ) {
    setStoppingAll(true);
    yield* Effect.forEach(
      Array.from(sessions.values()),
      (context) => stopSessionInternal(context, { emitExitEvent }),
      { concurrency: "unbounded", discard: true },
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          setStoppingAll(false);
        }),
      ),
    );
  });

  const stopAll: ClaudeAdapterShape["stopAll"] = () => stopAllInternal(true);

  yield* Effect.addFinalizer(() =>
    stopAllInternal(false).pipe(
      Effect.catch((cause) =>
        Effect.logError("Failed to emit Claude session shutdown event.", { cause }),
      ),
      Effect.tap(() => Queue.shutdown(runtimeEventQueue)),
      Effect.tap(() => managedNativeEventLogger?.close() ?? Effect.void),
    ),
  );

  return {
    provider: PROVIDER,
    capabilities: {
      sessionModelSwitch: "in-session",
      taskStop: true,
      messageDeliveryReceipts: true,
      nativeHostTools: true,
      sessionAgentContext: "session-start",
      agentModeRulesInSession: true,
    },
    startSession,
    forkSession,
    sendTurn,
    interruptTurn,
    compactIdleSession,
    stopTask,
    readThread,
    rollbackThread,
    respondToRequest,
    respondToUserInput,
    stopSession,
    listSessions,
    hasSession,
    stopAll,
    get streamEvents() {
      return Stream.fromQueue(runtimeEventQueue);
    },
  } satisfies ClaudeAdapterShape;
});
