import type { TurnId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { resolveAttachmentPath } from "../../../attachmentStore.ts";
import { ProviderAdapterRequestError } from "../../Errors.ts";
import type { ProviderAdapterShape } from "../../Services/ProviderAdapter.ts";
import {
  ANTIGRAVITY_AUTH_CONTINUATION_PROMPT,
  acpUsageTotalTokens,
  antigravityAcpModeForTurn,
  antigravityAcpTurnUsage,
  antigravityAuthExhaustedMessage,
  isAntigravityUnauthenticatedErrorText,
  parseAntigravityAcpPromptUsage,
  sumAntigravityAcpUsage,
} from "../../antigravityAcp.ts";
import { ANTIGRAVITY_DRIVER_KIND } from "../../antigravityRuntime.ts";
import { collaborationModePrompt } from "../../collaborationMode.ts";
import { providerOverloadRetryReason } from "../../providerOverloadRetry.ts";
import {
  CANCEL_GRACE_TIMEOUT,
  REACTIVE_SETTLE_AFTER_TEXT,
  REACTIVE_SETTLE_AFTER_USAGE,
  REACTIVE_SETTLE_AFTER_WAKEUP,
  REACTIVE_SETTLE_TOOLS_ONLY,
  asRecord,
  countRunningBackgroundTasks,
  encodeString,
  hasLiveActiveTurn,
  hasOpenForegroundToolCalls,
  hasPendingInteractions,
  type ActiveTurn,
  type AntigravityAdapterContext,
  type LiveProcess,
  type OpenReactiveTurnOptions,
  type ProcessLaunchConfig,
  type ReactiveTurnSettleReason,
  type SessionContext,
  type TurnOutcome,
} from "./adapterContext.ts";
import type { BackgroundPolling } from "./backgroundPolling.ts";
import type { EventTranslation } from "./eventTranslation.ts";
import type { ProcessLifecycle } from "./processLifecycle.ts";

export function makeTurnRuntime(
  ctx: AntigravityAdapterContext,
  backgroundPolling: BackgroundPolling,
  eventTranslation: EventTranslation,
  processLifecycle: ProcessLifecycle,
) {
  const {
    config,
    authRetryDelayMs,
    reactiveSettleAfterPlannerEndDuration,
    maxAuthRetryAttempts,
    fileSystem,
    scope,
    isContextLive,
    now,
    base,
    emit,
    error,
    cancelPendingApprovals,
    cancelReactiveSettle,
    maybeStopIdlePoller,
    sendJsonLine,
    enqueuePrompt,
    makeActiveTurn,
    flushStreamThinking,
    emitContextUsageSnapshot,
  } = ctx;

  const {
    stopAllRunningBackgroundTasks,
    promoteInFlightBackgroundableTools,
    pollSessionState,
    ensureSessionPoller,
  } = backgroundPolling;

  const { closeActiveAssistantSegment } = eventTranslation;
  const { closeProcess, spawnConfiguredProcess } = processLifecycle;

  const settleTurn = Effect.fn("AntigravityAdapter.settleTurn")(function* (
    context: SessionContext,
    turn: ActiveTurn,
    outcome: TurnOutcome,
  ) {
    if (turn.settled) return;
    if (turn.assistantUsageError !== null && !turn.interrupted) {
      outcome = { kind: "failed", failure: error("run", turn.assistantUsageError.trim()) };
    } else if (turn.assistantNetworkError !== null && outcome.kind === "completed") {
      // Retried silently on the transient-upstream backoff, which resumes the
      // started turn with a recovery nudge rather than resending the request.
      outcome = {
        kind: "failed",
        failure: new ProviderAdapterRequestError({
          provider: ANTIGRAVITY_DRIVER_KIND,
          method: "run",
          detail: `Antigravity: ${turn.assistantNetworkError}`,
          failureKind: "retryable-upstream",
        }),
      };
    }
    turn.settled = true;
    Deferred.doneUnsafe(turn.allPromptsDone, Exit.void);
    Deferred.doneUnsafe(turn.interruptedDeferred, Exit.void);
    if (outcome.kind === "completed" && turn.transientAuthFailure === null) {
      context.consecutiveAuthFailureCount = 0;
    }
    const proc = context.process;
    if (proc) {
      yield* cancelReactiveSettle(proc);
      const settledUpToStep = Math.max(
        proc.settledTranscriptToolActivityStep,
        proc.settledTranscriptPlannerEndStep,
        proc.lastTranscriptToolActivityStep,
        proc.lastTranscriptPlannerEndStep,
      );
      proc.settledTranscriptToolActivityStep = proc.lastTranscriptToolActivityStep;
      proc.settledTranscriptPlannerEndStep = proc.lastTranscriptPlannerEndStep;
      proc.settledTranscriptSystemMessageStep = Math.max(
        proc.settledTranscriptSystemMessageStep,
        Math.min(proc.lastTranscriptSystemMessageStep, settledUpToStep),
      );
    }
    if (context.active === turn) {
      context.active = undefined;
    }
    if (proc?.activeTurn === turn) {
      proc.activeTurn = undefined;
    }
    context.session = {
      ...context.session,
      status: "ready",
      activeTurnId: undefined,
      updatedAt: now(),
    };

    if (outcome.kind === "interrupted") {
      closeActiveAssistantSegment(context, turn);
      const interruptedUsage = turn.accumulatedUsage ?? turn.transcriptUsage;
      const interruptedTurnUsage = interruptedUsage
        ? antigravityAcpTurnUsage(interruptedUsage, turn.model)
        : null;
      emit({
        ...base(context.session.threadId, turn.id),
        type: "turn.completed",
        payload: {
          state: "interrupted",
          ...(interruptedUsage ? { usage: interruptedUsage } : {}),
          ...(interruptedTurnUsage ? { turnUsage: interruptedTurnUsage } : {}),
        },
      });
      if (proc) yield* maybeStopIdlePoller(proc);
      return;
    }

    if (outcome.kind === "failed") {
      closeActiveAssistantSegment(context, turn);
      const failureKind =
        outcome.failure.failureKind === "retryable-upstream"
          ? outcome.failure.failureKind
          : undefined;
      emit({
        ...base(context.session.threadId, turn.id),
        type: "runtime.error",
        payload: { message: outcome.failure.detail, ...(failureKind ? { failureKind } : {}) },
      });
      emit({
        ...base(context.session.threadId, turn.id),
        type: "turn.completed",
        payload: {
          state: "failed",
          errorMessage: outcome.failure.detail,
          ...(failureKind ? { failureKind } : {}),
        },
      });
      if (proc) yield* maybeStopIdlePoller(proc);
      return;
    }

    // Any command/timer/workflow still open when the turn signs off is running
    // in the background; announce it before `turn.completed` so the panel and
    // Agent-mode continuation gate see it immediately.
    if (proc && !proc.closed) {
      promoteInFlightBackgroundableTools(context, proc);
    }

    flushStreamThinking(context, turn, { force: true, advanceSegment: true });
    closeActiveAssistantSegment(context, turn);
    const effectiveUsage = outcome.usage ?? turn.transcriptUsage;
    const contextBreakdown = turn.lastPromptUsage ?? turn.lastTranscriptStepUsage ?? effectiveUsage;
    const turnUsage = effectiveUsage ? antigravityAcpTurnUsage(effectiveUsage, turn.model) : null;
    if (outcome.usage === null && effectiveUsage !== null) {
      context.settledTokens += acpUsageTotalTokens(effectiveUsage);
    }
    if (effectiveUsage && contextBreakdown) {
      const usedTokens = context.lastContextWindow?.used ?? acpUsageTotalTokens(contextBreakdown);
      emitContextUsageSnapshot(context, turn, {
        usedTokens,
        ...(context.lastContextWindow?.max !== undefined
          ? { maxTokens: context.lastContextWindow.max }
          : {}),
        breakdown: contextBreakdown,
      });
    }
    emit({
      ...base(context.session.threadId, turn.id),
      type: "turn.completed",
      payload: {
        state: "completed",
        ...(effectiveUsage ? { usage: effectiveUsage } : {}),
        ...(turnUsage ? { turnUsage } : {}),
      },
    });
    if (proc) {
      if (countRunningBackgroundTasks(proc) > 0) {
        yield* ensureSessionPoller(context, proc);
      } else {
        yield* maybeStopIdlePoller(proc);
      }
    }
  });

  const scheduleReactiveTurnSettle = (
    context: SessionContext,
    proc: LiveProcess,
    turn: ActiveTurn,
    reason: ReactiveTurnSettleReason,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      // Never downgrade or extend a reactive turn that has already produced
      // ACP activity with a delayed `"wakeup"` timer.
      if (
        reason === "wakeup" &&
        (turn.sawServerActivity || turn.textSinceLastTool || turn.toolCallsSeen > 0)
      ) {
        return;
      }
      yield* cancelReactiveSettle(proc);
      if (proc.closed || proc.activeTurn !== turn) return;
      if (!turn.synthetic || turn.promptsInFlight > 0 || turn.settled || turn.interrupted) return;
      if (hasPendingInteractions(context) || hasOpenForegroundToolCalls(proc, turn.id)) return;
      const myEpoch = proc.reactiveSettleEpoch;
      const delay =
        reason === "planner_end" || turn.plannerEndObserved || turn.transientAuthFailure !== null
          ? reactiveSettleAfterPlannerEndDuration
          : reason === "usage" && (turn.textSinceLastTool || turn.assistantWarningBuffer.length > 0)
            ? REACTIVE_SETTLE_AFTER_USAGE
            : reason === "text" &&
                (turn.textSinceLastTool || turn.assistantWarningBuffer.length > 0)
              ? REACTIVE_SETTLE_AFTER_TEXT
              : reason === "wakeup"
                ? REACTIVE_SETTLE_AFTER_WAKEUP
                : REACTIVE_SETTLE_TOOLS_ONLY;
      const canStillSettle = () =>
        !proc.closed &&
        proc.activeTurn === turn &&
        turn.synthetic &&
        turn.promptsInFlight === 0 &&
        !turn.settled &&
        !turn.interrupted &&
        !hasPendingInteractions(context) &&
        !hasOpenForegroundToolCalls(proc, turn.id) &&
        proc.reactiveSettleEpoch === myEpoch;
      proc.reactiveSettleFiber = yield* Effect.sleep(delay).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            if (!canStillSettle()) return;
            const pollOutcome = yield* pollSessionState(context, proc, {
              fromReactiveSettle: true,
              settlingTurn: true,
            });
            if (!canStillSettle()) return;
            if (pollOutcome.sawPlannerToolCalls) {
              if (proc.reactiveSettleEpoch === myEpoch) {
                proc.reactiveSettleFiber = undefined;
              }
              yield* scheduleReactiveTurnSettle(context, proc, turn, "thought");
              return;
            }
            // Detach before `settleTurn` so `settleTurn`'s `cancelReactiveSettle(proc)`
            // does not self-interrupt the settling fiber before `turn.completed` emits.
            if (proc.reactiveSettleEpoch === myEpoch) {
              proc.reactiveSettleFiber = undefined;
            }
            if (turn.assistantUsageError === null && turn.transientAuthFailure !== null) {
              yield* recoverReactiveTurnAfterTransientAuthError(context, proc, turn).pipe(
                Effect.forkIn(scope),
              );
              return;
            }
            yield* settleTurn(context, turn, { kind: "completed", usage: turn.accumulatedUsage });
            if (
              turn.assistantUsageError === null &&
              pollOutcome.completedBackgroundTaskDuringSettle &&
              !proc.closed &&
              !hasLiveActiveTurn(context, proc)
            ) {
              const nextWakeup = yield* openReactiveTurn(context, proc, {
                source: pollOutcome.sawWakeupSystemMessageDuringSettle
                  ? "wakeup_transcript"
                  : "wakeup_pending_transcript",
              });
              yield* scheduleReactiveTurnSettle(context, proc, nextWakeup, "wakeup");
            }
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (proc.reactiveSettleEpoch === myEpoch) {
              proc.reactiveSettleFiber = undefined;
            }
          }),
        ),
        Effect.forkIn(proc.scope),
      );
    });

  const openReactiveTurn = (
    context: SessionContext,
    proc: LiveProcess,
    options?: OpenReactiveTurnOptions,
  ): Effect.Effect<ActiveTurn> =>
    Effect.gen(function* () {
      const existing = proc.activeTurn ?? context.active;
      if (existing && !existing.settled && !existing.interrupted) return existing;
      const turn = yield* makeActiveTurn({
        model: context.session.model,
        synthetic: true,
        promptsInFlight: 0,
        proc,
        wakeupPendingTranscript: options?.source === "wakeup_pending_transcript",
      });
      context.active = turn;
      proc.activeTurn = turn;
      context.session = {
        ...context.session,
        status: "running",
        activeTurnId: turn.id,
        updatedAt: now(),
      };
      emit({
        ...base(context.session.threadId, turn.id),
        type: "turn.started",
        payload: turn.model ? { model: turn.model } : {},
      });
      yield* ensureSessionPoller(context, proc);
      return turn;
    });

  const interruptActiveTurn = Effect.fn("AntigravityAdapter.interruptActiveTurn")(function* (
    context: SessionContext,
    turnId?: TurnId,
  ) {
    const active = context.active;
    if (!active || (turnId && turnId !== active.id)) return;
    if (active.interrupted) {
      Deferred.doneUnsafe(active.interruptedDeferred, Exit.void);
      yield* settleTurn(context, active, { kind: "interrupted" });
      return;
    }
    active.interrupted = true;
    Deferred.doneUnsafe(active.interruptedDeferred, Exit.void);
    for (const starting of Array.from(context.startingProcesses)) {
      if (starting.ownerTurn === active) {
        yield* closeProcess(context, starting, { graceful: false }).pipe(
          Effect.ignore,
          Effect.forkDetach,
        );
      }
    }
    const proc = context.process;
    let cancelledInProcess = false;

    yield* Effect.ensuring(
      Effect.gen(function* () {
        yield* cancelPendingApprovals(context);
        if (proc && !proc.closed && proc.sessionId !== undefined) {
          yield* cancelReactiveSettle(proc);
          stopAllRunningBackgroundTasks(context, proc, "Stopped when the turn was interrupted.");
          // Cancel in-process via ACP `session/cancel` so the warm `agy acp`
          // process stays alive for subsequent turns with zero server restart.
          yield* sendJsonLine(proc, {
            jsonrpc: "2.0",
            method: "session/cancel",
            params: { sessionId: proc.sessionId },
          }).pipe(Effect.ignore);
          if (active.promptsInFlight === 0) {
            // Synthetic reactive turn has no open `session/prompt` RPC to wait on.
            cancelledInProcess = true;
            if (proc.activeTurn === active) {
              proc.activeTurn = undefined;
            }
          } else {
            const drained = yield* Deferred.await(active.allPromptsDone).pipe(
              Effect.timeoutOption(CANCEL_GRACE_TIMEOUT),
            );
            if (Option.isSome(drained) && !proc.closed) {
              cancelledInProcess = true;
              if (proc.activeTurn === active) {
                proc.activeTurn = undefined;
              }
            } else {
              if (proc.activeTurn === active) {
                proc.activeTurn = undefined;
              }
              yield* closeProcess(context, proc, { graceful: false });
            }
          }
        }
      }),
      Effect.gen(function* () {
        // If the caller's interrupt timeout aborted before `session/cancel`
        // completed, detach and kill the wedged child in the background so
        // the next turn starts cleanly on a resumed process.
        if (!cancelledInProcess && proc && !proc.closed) {
          if (proc.activeTurn === active) {
            proc.activeTurn = undefined;
          }
          if (context.process === proc) {
            context.process = undefined;
          }
          yield* closeProcess(context, proc, { graceful: false }).pipe(
            Effect.ignore,
            Effect.forkDetach,
          );
        }
        yield* settleTurn(context, active, { kind: "interrupted" });
      }),
    );
  });

  const buildPromptBlocks = Effect.fn("AntigravityAdapter.buildPromptBlocks")(function* (input: {
    readonly rawInput: string | undefined;
    readonly attachments: NonNullable<
      Parameters<ProviderAdapterShape<ProviderAdapterRequestError>["sendTurn"]>[0]["attachments"]
    >;
    readonly interactionMode: "default" | "plan" | "agent" | undefined;
    readonly cwd: string;
  }) {
    const requestedAttachments = input.attachments;
    const resolvedImages: Array<{ readonly path: string; readonly mimeType: string }> = [];
    const resolvedOtherPaths: Array<string> = [];
    for (const attachment of requestedAttachments) {
      if (config.attachmentsDir === undefined) continue;
      const resolved = resolveAttachmentPath({
        attachmentsDir: config.attachmentsDir,
        attachment,
      });
      if (!resolved) continue;
      if (attachment.type === "image") {
        resolvedImages.push({ path: resolved, mimeType: attachment.mimeType });
      } else {
        resolvedOtherPaths.push(resolved);
      }
    }
    const resolvedCount = resolvedImages.length + resolvedOtherPaths.length;
    if (requestedAttachments.length > 0 && resolvedCount === 0) {
      return yield* error(
        "sendTurn",
        "Antigravity could not resolve the attached file paths on disk.",
      );
    }
    const trimmedInput = input.rawInput?.trim() ?? "";
    if (trimmedInput.length === 0 && resolvedCount === 0) {
      return yield* error("sendTurn", "A text prompt or attachment is required.");
    }

    const imageBlocks: Array<{
      readonly type: "image";
      readonly data: string;
      readonly mimeType: string;
    }> = [];
    for (const attachment of resolvedImages) {
      const bytes = yield* fileSystem
        .readFile(attachment.path)
        .pipe(
          Effect.mapError((cause) =>
            error(
              "sendTurn",
              `Antigravity could not read attachment '${attachment.path}': ${cause.message}`,
            ),
          ),
        );
      imageBlocks.push({
        type: "image",
        data: Buffer.from(bytes).toString("base64"),
        mimeType: attachment.mimeType,
      });
    }

    // ACP mode enforces Plan/Build permissions, while Solla's own Agent-mode
    // (`AGENT_STOP`) and Plan-mode (`<proposed_plan>`) contracts ride in the prompt.
    const modeInstructions =
      input.interactionMode === "agent" || input.interactionMode === "plan"
        ? `${collaborationModePrompt(input.interactionMode)}\n\n`
        : "";
    const otherAttachmentNote =
      resolvedOtherPaths.length === 0
        ? ""
        : [
            "The user attached files on disk:",
            ...resolvedOtherPaths.map((resolved) => `- ${resolved}`),
          ].join("\n");
    const baseText =
      trimmedInput.length > 0
        ? (input.rawInput ?? trimmedInput)
        : resolvedImages.length === 1
          ? "Please inspect the attached image."
          : resolvedImages.length > 1
            ? `Please inspect the ${resolvedImages.length} attached images.`
            : otherAttachmentNote;
    const textBody =
      otherAttachmentNote.length > 0 && baseText !== otherAttachmentNote
        ? `${baseText}\n\n${otherAttachmentNote}`
        : baseText;
    const promptText = `${modeInstructions}The Solla project working directory is ${encodeString(input.cwd)}. Use that directory explicitly for command tools; AGY's default scratch directory is not this project.\n\n${textBody}`;

    return [{ type: "text" as const, text: promptText }, ...imageBlocks];
  });

  const awaitAuthRetryBackoff = Effect.fn("AntigravityAdapter.awaitAuthRetryBackoff")(function* (
    context: SessionContext,
    active: ActiveTurn,
    detail: string,
  ) {
    if (
      active.interrupted ||
      active.settled ||
      context.active !== active ||
      !isContextLive(context)
    ) {
      return { ok: false as const, kind: "interrupted" as const };
    }
    if (maxAuthRetryAttempts <= 0 || context.consecutiveAuthFailureCount >= maxAuthRetryAttempts) {
      return {
        ok: false as const,
        kind: "exhausted" as const,
        failure: error("run", antigravityAuthExhaustedMessage(maxAuthRetryAttempts)),
      };
    }
    context.consecutiveAuthFailureCount += 1;
    const attempt = context.consecutiveAuthFailureCount;
    const delayMs = Math.max(0, Math.trunc(authRetryDelayMs(attempt)));
    emit({
      ...base(context.session.threadId, active.id),
      type: "session.state.changed",
      payload: {
        state: "running",
        reason: providerOverloadRetryReason({
          attempt,
          maxAttempts: maxAuthRetryAttempts,
          delayMs,
        }),
        detail: {
          status: 401,
          attempt,
          maxAttempts: maxAuthRetryAttempts,
          delayMs,
          detail,
        },
      },
    });
    if (delayMs > 0) {
      yield* Effect.raceFirst(
        Effect.sleep(Duration.millis(delayMs)),
        Deferred.await(active.interruptedDeferred),
      );
    }
    if (
      active.interrupted ||
      active.settled ||
      context.active !== active ||
      !isContextLive(context)
    ) {
      return { ok: false as const, kind: "interrupted" as const };
    }
    return { ok: true as const, attempt, delayMs };
  });

  const settleTurnIfDrained = Effect.fn("AntigravityAdapter.settleTurnIfDrained")(function* (
    context: SessionContext,
    proc: LiveProcess,
    turn: ActiveTurn,
  ) {
    if (turn.promptsInFlight > 0) return;
    if (turn.authRecoveryInFlight) return;
    if (
      turn.assistantUsageError === null &&
      turn.transientAuthFailure !== null &&
      !turn.interrupted &&
      !turn.settled
    ) {
      if (proc.activeTurn === turn) {
        proc.activeTurn = undefined;
      }
      yield* recoverReactiveTurnAfterTransientAuthError(context, proc, turn).pipe(
        Effect.forkIn(scope),
      );
      return;
    }
    Deferred.doneUnsafe(turn.allPromptsDone, Exit.void);
    if (turn.interrupted || turn.settled) return;

    // One last transcript pass before `turn.completed` so thoughts and newly
    // spawned background tasks / subagents land in order before turn completion.
    const pollOutcome = yield* pollSessionState(context, proc, { settlingTurn: true });
    if (turn.interrupted || turn.settled) return;

    if (proc.activeTurn === turn) {
      proc.activeTurn = undefined;
    }

    if (turn.lastStopReason === "cancelled") {
      yield* settleTurn(context, turn, { kind: "interrupted" });
      return;
    }

    if (turn.lastError !== undefined) {
      yield* settleTurn(context, turn, { kind: "failed", failure: turn.lastError });
      return;
    }

    if (!turn.textReceived && turn.lastPermissionError !== null) {
      yield* settleTurn(context, turn, {
        kind: "failed",
        failure: error(
          "run",
          `Antigravity stopped because a command was blocked by permissions (${turn.lastPermissionError}). Switch this thread to Full Access to allow unsandboxed commands.`,
        ),
      });
      return;
    }

    yield* settleTurn(context, turn, { kind: "completed", usage: turn.accumulatedUsage });
    if (
      turn.assistantUsageError === null &&
      pollOutcome.completedBackgroundTaskDuringSettle &&
      !proc.closed &&
      !hasLiveActiveTurn(context, proc)
    ) {
      const wakeupTurn = yield* openReactiveTurn(context, proc, {
        source: pollOutcome.sawWakeupSystemMessageDuringSettle
          ? "wakeup_transcript"
          : "wakeup_pending_transcript",
      });
      yield* scheduleReactiveTurnSettle(context, proc, wakeupTurn, "wakeup");
    }
  });

  const finishPromptInTurn = Effect.fn("AntigravityAdapter.finishPromptInTurn")(function* (
    context: SessionContext,
    proc: LiveProcess,
    turn: ActiveTurn,
    outcome:
      | { readonly ok: true; readonly result: unknown }
      | { readonly ok: false; readonly failure: ProviderAdapterRequestError },
  ) {
    if (outcome.ok) {
      const resultRecord = asRecord(outcome.result);
      const stopReason =
        typeof resultRecord?.stopReason === "string" ? resultRecord.stopReason : undefined;
      if (stopReason !== undefined) {
        turn.lastStopReason = stopReason;
      }
      const promptUsage = parseAntigravityAcpPromptUsage(resultRecord?.usage);
      if (promptUsage) {
        turn.accumulatedUsage = sumAntigravityAcpUsage(turn.accumulatedUsage, promptUsage);
        turn.lastPromptUsage = promptUsage;
        context.settledTokens += acpUsageTotalTokens(promptUsage);
      }
    } else {
      turn.lastError = outcome.failure;
    }

    turn.promptsInFlight = Math.max(0, turn.promptsInFlight - 1);
    if (turn.promptsInFlight > 0) {
      // Another steered `session/prompt` is still running on this turn.
      // `agy acp` resolves the earlier prompt immediately when steered; do not
      // settle until the last prompt in flight completes.
      return;
    }

    yield* settleTurnIfDrained(context, proc, turn);
  });

  const watchPromptInTurn = Effect.fn("AntigravityAdapter.watchPromptInTurn")(function* (input: {
    readonly context: SessionContext;
    readonly initialProc: LiveProcess;
    readonly initialDeferred: Deferred.Deferred<unknown, ProviderAdapterRequestError>;
    readonly active: ActiveTurn;
    readonly launchConfig: ProcessLaunchConfig;
    readonly model: string | undefined;
    readonly effort: string | undefined;
    readonly mode: "plan" | "auto" | "accept-edits" | "default";
    readonly initialPromptBlocks: ReadonlyArray<Record<string, unknown>>;
    readonly canRespawnOnEarlyExit: boolean;
  }) {
    const { context, active, launchConfig, model, effort, mode, initialPromptBlocks } = input;
    let currentProc = input.initialProc;
    let currentDeferred = input.initialDeferred;
    let canRespawnOnEarlyExit = input.canRespawnOnEarlyExit;

    const canCommitTurn = () =>
      isContextLive(context) && !active.interrupted && !active.settled && context.active === active;

    const respawnAfterTransientAuthFailure = Effect.fn(
      "AntigravityAdapter.respawnAfterTransientAuthFailure",
    )(function* (initialDetail: string) {
      let authDetail = initialDetail.trim();
      while (true) {
        if (currentProc.activeTurn === active) {
          currentProc.activeTurn = undefined;
        }
        // Always await prior process teardown (`closedDone`) before spawning a
        // replacement with `session/resume` so the old child cannot overlap.
        yield* closeProcess(context, currentProc, { graceful: false });
        const backoff = yield* awaitAuthRetryBackoff(context, active, authDetail);
        if (!backoff.ok) {
          return backoff;
        }
        const respawned = yield* spawnConfiguredProcess(
          context,
          launchConfig,
          {
            model: active.model ?? model,
            effort: context.effort ?? effort,
            mode,
          },
          { ownerTurn: active, shouldCommit: canCommitTurn },
        ).pipe(Effect.result);
        if (respawned._tag === "Failure") {
          if (isAntigravityUnauthenticatedErrorText(respawned.failure.detail) && canCommitTurn()) {
            authDetail = respawned.failure.detail;
            continue;
          }
          if (!canCommitTurn()) {
            return { ok: false as const, kind: "interrupted" as const };
          }
          return { ok: false as const, kind: "failed" as const, failure: respawned.failure };
        }
        const freshProc = respawned.success;
        if (!canCommitTurn()) {
          if (
            (context.process === freshProc &&
              (context.active === undefined || context.active === active)) ||
            !isContextLive(context)
          ) {
            yield* closeProcess(context, freshProc, { graceful: false });
          }
          return { ok: false as const, kind: "interrupted" as const };
        }
        currentProc = freshProc;
        active.baselineToolActivityStep = currentProc.settledTranscriptToolActivityStep;
        active.baselineSystemMessageStep = currentProc.settledTranscriptSystemMessageStep;
        active.baselinePlannerEndStep = currentProc.settledTranscriptPlannerEndStep;
        currentProc.activeTurn = active;
        yield* ensureSessionPoller(context, currentProc);
        if (!canCommitTurn()) {
          if (currentProc.activeTurn === active) {
            currentProc.activeTurn = undefined;
          }
          if (
            (context.process === currentProc &&
              (context.active === undefined || context.active === active)) ||
            !isContextLive(context)
          ) {
            yield* closeProcess(context, currentProc, { graceful: false });
          }
          return { ok: false as const, kind: "interrupted" as const };
        }
        const retryPromptBlocks =
          active.toolCallsSeen > 0 || active.textReceived
            ? [{ type: "text" as const, text: ANTIGRAVITY_AUTH_CONTINUATION_PROMPT }]
            : (active.latestPromptBlocks ?? initialPromptBlocks);
        const retried = yield* enqueuePrompt(currentProc, retryPromptBlocks).pipe(Effect.result);
        if (retried._tag === "Failure") {
          const retryAuthDetail =
            active.transientAuthFailure ??
            (isAntigravityUnauthenticatedErrorText(retried.failure.detail)
              ? retried.failure.detail
              : isAntigravityUnauthenticatedErrorText(currentProc.stderr)
                ? currentProc.stderr.trim()
                : null);
          if (retryAuthDetail !== null && canCommitTurn()) {
            authDetail = retryAuthDetail;
            continue;
          }
          if (!canCommitTurn()) {
            if (currentProc.activeTurn === active) {
              currentProc.activeTurn = undefined;
            }
            if (
              (context.process === currentProc &&
                (context.active === undefined || context.active === active)) ||
              !isContextLive(context)
            ) {
              yield* closeProcess(context, currentProc, { graceful: false });
            }
            return { ok: false as const, kind: "interrupted" as const };
          }
          return { ok: false as const, kind: "failed" as const, failure: retried.failure };
        }
        active.promptsInFlight = 1;
        return { ok: true as const, proc: currentProc, deferred: retried.success };
      }
    });

    const recoverAuthFailure = Effect.fn("AntigravityAdapter.recoverAuthFailure")(function* (
      authDetail: string,
    ) {
      active.authRecoveryInFlight = true;
      active.transientAuthFailure = null;
      active.assistantWarningBuffer = "";
      active.suppressingAuthErrorSegment = false;
      const recovered = yield* respawnAfterTransientAuthFailure(authDetail).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            active.authRecoveryInFlight = false;
          }),
        ),
      );
      if (recovered.ok) {
        currentProc = recovered.proc;
        currentDeferred = recovered.deferred;
        active.promptsInFlight = 1;
        canRespawnOnEarlyExit = false;
        return true;
      }
      if (recovered.kind === "interrupted") {
        active.promptsInFlight = 0;
        yield* settleTurn(context, active, { kind: "interrupted" });
        return false;
      }
      active.promptsInFlight = 0;
      yield* settleTurn(context, active, { kind: "failed", failure: recovered.failure });
      return false;
    });

    while (true) {
      const result = yield* Deferred.await(currentDeferred).pipe(Effect.result);

      if (
        active.authRecoveryInFlight ||
        (context.process !== undefined && currentProc !== context.process)
      ) {
        // Another prompt watcher on this turn already owns transient 401 recovery
        // (or already attached a replacement process whose `promptsInFlight` was
        // reset to 1). Exit quietly without mutating the recovered turn's count.
        return;
      }

      const authDetail =
        active.transientAuthFailure ??
        (result._tag === "Failure" && isAntigravityUnauthenticatedErrorText(result.failure.detail)
          ? result.failure.detail
          : null);

      if (authDetail !== null && canCommitTurn()) {
        if (result._tag === "Success") {
          const resultRecord = asRecord(result.success);
          const promptUsage = parseAntigravityAcpPromptUsage(resultRecord?.usage);
          if (promptUsage) {
            active.accumulatedUsage = sumAntigravityAcpUsage(active.accumulatedUsage, promptUsage);
            active.lastPromptUsage = promptUsage;
            context.settledTokens += acpUsageTotalTokens(promptUsage);
          }
        }
        if (yield* recoverAuthFailure(authDetail)) {
          continue;
        }
        return;
      }

      if (
        result._tag === "Failure" &&
        canRespawnOnEarlyExit &&
        currentProc.closed &&
        !active.sawServerActivity &&
        canCommitTurn() &&
        active.promptsInFlight === 1
      ) {
        canRespawnOnEarlyExit = false;
        const respawned = yield* spawnConfiguredProcess(
          context,
          launchConfig,
          {
            model: active.model ?? model,
            effort: context.effort ?? effort,
            mode,
          },
          { ownerTurn: active, shouldCommit: canCommitTurn },
        ).pipe(Effect.result);
        if (respawned._tag === "Success") {
          if (!canCommitTurn()) {
            if (
              (context.process === respawned.success &&
                (context.active === undefined || context.active === active)) ||
              !isContextLive(context)
            ) {
              yield* closeProcess(context, respawned.success, { graceful: false });
            }
            active.promptsInFlight = 0;
            yield* settleTurn(context, active, { kind: "interrupted" });
            return;
          }
          if (currentProc.activeTurn === active) {
            currentProc.activeTurn = undefined;
          }
          currentProc = respawned.success;
          currentProc.activeTurn = active;
          yield* ensureSessionPoller(context, currentProc);
          if (!canCommitTurn()) {
            if (currentProc.activeTurn === active) {
              currentProc.activeTurn = undefined;
            }
            if (
              (context.process === currentProc &&
                (context.active === undefined || context.active === active)) ||
              !isContextLive(context)
            ) {
              yield* closeProcess(context, currentProc, { graceful: false });
            }
            active.promptsInFlight = 0;
            yield* settleTurn(context, active, { kind: "interrupted" });
            return;
          }
          const retried = yield* enqueuePrompt(
            currentProc,
            active.latestPromptBlocks ?? initialPromptBlocks,
          ).pipe(Effect.result);
          if (retried._tag === "Success") {
            currentDeferred = retried.success;
            continue;
          }
          const earlyRetryAuthDetail =
            active.transientAuthFailure ??
            (isAntigravityUnauthenticatedErrorText(retried.failure.detail)
              ? retried.failure.detail
              : isAntigravityUnauthenticatedErrorText(currentProc.stderr)
                ? currentProc.stderr.trim()
                : null);
          if (earlyRetryAuthDetail !== null && canCommitTurn()) {
            if (yield* recoverAuthFailure(earlyRetryAuthDetail)) {
              continue;
            }
            return;
          }
          yield* finishPromptInTurn(context, currentProc, active, {
            ok: false,
            failure: retried.failure,
          });
          return;
        }
        if (isAntigravityUnauthenticatedErrorText(respawned.failure.detail) && canCommitTurn()) {
          if (yield* recoverAuthFailure(respawned.failure.detail)) {
            continue;
          }
          return;
        }
        if (!canCommitTurn()) {
          active.promptsInFlight = 0;
          yield* settleTurn(context, active, { kind: "interrupted" });
          return;
        }
        yield* finishPromptInTurn(context, currentProc, active, {
          ok: false,
          failure: respawned.failure,
        });
        return;
      }

      yield* finishPromptInTurn(
        context,
        currentProc,
        active,
        result._tag === "Success"
          ? { ok: true, result: result.success }
          : { ok: false, failure: result.failure },
      );
      return;
    }
  });

  const recoverReactiveTurnAfterTransientAuthError = (
    context: SessionContext,
    proc: LiveProcess,
    turn: ActiveTurn,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const canCommitTurn = () =>
        isContextLive(context) && !turn.interrupted && !turn.settled && context.active === turn;
      if (!canCommitTurn() || turn.authRecoveryInFlight) return;
      const authDetail = (turn.transientAuthFailure ?? "UNAUTHENTICATED (code 401)").trim();
      turn.authRecoveryInFlight = true;
      turn.transientAuthFailure = null;
      turn.assistantWarningBuffer = "";
      turn.suppressingAuthErrorSegment = false;

      const launchConfig: ProcessLaunchConfig = {
        skipPermissions: context.session.runtimeMode === "full-access",
        cwd: context.session.cwd ?? config.cwd,
      };
      const mode = antigravityAcpModeForTurn({
        interactionMode: undefined,
        runtimeMode: context.session.runtimeMode,
      });
      const continuationPromptBlocks = [
        { type: "text" as const, text: ANTIGRAVITY_AUTH_CONTINUATION_PROMPT },
      ];

      const recovered = yield* Effect.gen(function* () {
        yield* cancelReactiveSettle(proc);
        let currentProc = proc;
        let currentDetail = authDetail;
        while (true) {
          if (currentProc.activeTurn === turn) {
            currentProc.activeTurn = undefined;
          }
          yield* closeProcess(context, currentProc, { graceful: false });
          const backoff = yield* awaitAuthRetryBackoff(context, turn, currentDetail);
          if (!backoff.ok) {
            return backoff;
          }
          const respawned = yield* spawnConfiguredProcess(
            context,
            launchConfig,
            {
              model: turn.model ?? context.session.model,
              effort: context.effort,
              mode,
            },
            { ownerTurn: turn, shouldCommit: canCommitTurn },
          ).pipe(Effect.result);
          if (respawned._tag === "Failure") {
            if (
              isAntigravityUnauthenticatedErrorText(respawned.failure.detail) &&
              canCommitTurn()
            ) {
              currentDetail = respawned.failure.detail;
              continue;
            }
            if (!canCommitTurn()) {
              return { ok: false as const, kind: "interrupted" as const };
            }
            return { ok: false as const, kind: "failed" as const, failure: respawned.failure };
          }
          const freshProc = respawned.success;
          if (!canCommitTurn()) {
            if (
              (context.process === freshProc &&
                (context.active === undefined || context.active === turn)) ||
              !isContextLive(context)
            ) {
              yield* closeProcess(context, freshProc, { graceful: false });
            }
            return { ok: false as const, kind: "interrupted" as const };
          }
          currentProc = freshProc;
          turn.baselineToolActivityStep = currentProc.settledTranscriptToolActivityStep;
          turn.baselineSystemMessageStep = currentProc.settledTranscriptSystemMessageStep;
          turn.baselinePlannerEndStep = currentProc.settledTranscriptPlannerEndStep;
          currentProc.activeTurn = turn;
          yield* ensureSessionPoller(context, currentProc);
          if (!canCommitTurn()) {
            if (currentProc.activeTurn === turn) {
              currentProc.activeTurn = undefined;
            }
            if (
              (context.process === currentProc &&
                (context.active === undefined || context.active === turn)) ||
              !isContextLive(context)
            ) {
              yield* closeProcess(context, currentProc, { graceful: false });
            }
            return { ok: false as const, kind: "interrupted" as const };
          }
          const retried = yield* enqueuePrompt(currentProc, continuationPromptBlocks).pipe(
            Effect.result,
          );
          if (retried._tag === "Failure") {
            const retryAuthDetail =
              turn.transientAuthFailure ??
              (isAntigravityUnauthenticatedErrorText(retried.failure.detail)
                ? retried.failure.detail
                : isAntigravityUnauthenticatedErrorText(currentProc.stderr)
                  ? currentProc.stderr.trim()
                  : null);
            if (retryAuthDetail !== null && canCommitTurn()) {
              currentDetail = retryAuthDetail;
              continue;
            }
            if (!canCommitTurn()) {
              if (currentProc.activeTurn === turn) {
                currentProc.activeTurn = undefined;
              }
              if (
                (context.process === currentProc &&
                  (context.active === undefined || context.active === turn)) ||
                !isContextLive(context)
              ) {
                yield* closeProcess(context, currentProc, { graceful: false });
              }
              return { ok: false as const, kind: "interrupted" as const };
            }
            return { ok: false as const, kind: "failed" as const, failure: retried.failure };
          }
          turn.synthetic = false;
          turn.promptsInFlight = 1;
          turn.latestPromptBlocks = continuationPromptBlocks;
          return { ok: true as const, proc: currentProc, deferred: retried.success };
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            turn.authRecoveryInFlight = false;
          }),
        ),
      );

      if (!recovered.ok) {
        if (recovered.kind === "interrupted") {
          yield* settleTurn(context, turn, { kind: "interrupted" });
        } else {
          yield* settleTurn(context, turn, { kind: "failed", failure: recovered.failure });
        }
        return;
      }

      yield* watchPromptInTurn({
        context,
        initialProc: recovered.proc,
        initialDeferred: recovered.deferred,
        active: turn,
        launchConfig,
        model: turn.model ?? context.session.model,
        effort: context.effort,
        mode,
        initialPromptBlocks: continuationPromptBlocks,
        canRespawnOnEarlyExit: false,
      });
    });

  return {
    settleTurn,
    scheduleReactiveTurnSettle,
    openReactiveTurn,
    interruptActiveTurn,
    buildPromptBlocks,
    awaitAuthRetryBackoff,
    settleTurnIfDrained,
    finishPromptInTurn,
    watchPromptInTurn,
    recoverReactiveTurnAfterTransientAuthError,
  };
}

export type TurnRuntime = ReturnType<typeof makeTurnRuntime>;
