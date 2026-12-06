import { providerTextOf } from "../../messageSender.ts";
import { hasBackgroundHeldSelection, isHeldMessageId } from "@t3tools/shared/heldMessages";
import { isProjectStorageCleanupMessageId } from "@t3tools/shared/automaticMessages";
import {
  MessageId,
  type OrchestrationThread,
  type OrchestrationThreadShell,
  ThreadId,
  type TurnId,
} from "@t3tools/contracts";
import {
  AGENT_CONTINUE_PROMPT,
  emittedAgentStop,
  isProviderAuthenticationFailure,
  isTerminalProviderRefusal,
  shouldAgentContinueAfterReply,
} from "@t3tools/shared/agentMode";
import { RESUME_PROMPT } from "@t3tools/shared/resumePrompt";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ProviderAdapterRequestError } from "../../../provider/Errors.ts";
import { isHistoryUnusableFailure } from "../../../provider/historyUnusableFailure.ts";
import {
  shouldRetryTransientUpstream,
  transientUpstreamRetryDelayMs,
} from "../../transientUpstreamRetry.ts";
import { type ProviderServiceNativeDispatchRoute } from "../../../provider/Services/ProviderService.ts";
import {
  ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON,
  type ThreadWorkObligation,
} from "../../../persistence/Services/ThreadWorkObligations.ts";
import {
  type ThreadWorkExecutionOutcome,
  type ThreadWorkHandler,
} from "../../Services/ThreadWorkScheduler.ts";
import { classifyDeferredRecoveryFailure } from "../../deferredRecovery.ts";
import {
  activeTurnMessageIdFromSourceTurnId,
  activeTurnWorkSourceId,
  agentAutoResumeIds,
  agentContinuationShouldAwaitBackgroundTask,
  isAwaitingPersonDecision,
  isControlOnlyAgentTurn,
  agentLoopSignedOffSinceUserIntent,
  shouldAutoContinueCompletedAgentTurn,
  shouldDispatchStartupResume,
  shouldWaitForStartupResume,
  startupAutoResumeIds,
  STARTUP_RESUME_SIGNED_OFF_REASON,
} from "../../agentModeContinuation.ts";
import { browserTabCleanupSourceTurnId } from "@t3tools/shared/browserTabCleanup";
import {
  PROVIDER_HISTORY_RESET_ACTIVITY_KIND,
  PROVIDER_HISTORY_RESET_SUMMARY,
  PROVIDER_HISTORY_COMPACTED_ACTIVITY_KIND,
  PROVIDER_HISTORY_COMPACTED_SUMMARY,
  PROVIDER_SILENCE_RESTART_ACTIVITY_KIND,
  providerSilenceRestartSummary,
  MAX_HISTORY_RECOVERIES_PER_WINDOW,
  HISTORY_RECOVERY_WINDOW_MS,
  describeOversizedToolResult,
  activitiesSinceHistoryRecovery,
  freshSessionOverflowed,
  FRESH_SESSION_OVERFLOW_REASON,
  SYNTHETIC_DISPATCH_SUPERSEDED_METHOD,
  type TurnStartRequestedPayload,
  PENDING_FORK_DELIVERY_REASON,
  BLOCKING_TURN_ENDED_REASON_PREFIX,
  BLOCKING_TURN_STILL_LISTED_RETRY_SECONDS,
  AGENT_LOOP_MAX_CONSECUTIVE_CONTINUATIONS,
  findProviderAdapterRequestError,
  isProviderRequestValidationFailure,
  isRetryableUpstreamFailure,
  isLocalProviderControlPlaneTimeout,
  isLocalProviderResumeTimeout,
  isProviderContextRecoveryRequired,
  isSyntheticDispatchSuperseded,
  classifyTurnStartRecovery,
  classifyAuthenticationResumeDispatch,
  countContinuationsSinceUserIntent,
  providerTurnProducedOutput,
  providerInteractionMode,
} from "../ProviderCommandReactor.logic.ts";
const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
import type {
  ProviderCommandReactorContext,
  ProviderCommandReactorLiveOptions,
} from "./reactorContext.ts";
import type { TurnControlHandlers } from "./turnControlHandlers.ts";

export function makeRecoveryWorkHandlers(
  ctx: ProviderCommandReactorContext,
  turnControl: TurnControlHandlers,
  options?: ProviderCommandReactorLiveOptions,
) {
  const {
    processStartedAtEpochMs,
    orchestrationEngine,
    projectionSnapshotQuery,
    providerService,
    providerRegistry,
    threadWorkObligations,
    threadWorkScheduler,
    serverCommandId,
    serverEventId,
    threadModelSelections,
    pendingForks,
    forkHeldDeliveries,
    appendProviderFailureActivity,
    appendQueuedTurnPromotionActivity,
    appendQueuedTurnHandoffActivity,
    formatFailureDetail,
    setThreadSession,
    setThreadSessionErrorOnTurnStartFailure,
    resolveThread,
    sendTurnWithModelPolicy,
    heldMessageNeverSent,
    buildSendTurnRequestForThread,
    sendProjectedUserTurn,
    stopProviderSession,
    waitForMessageDelivery,
    deliveryFollowsThreadSelection,
    getPersistedTurnStartContext,
  } = ctx;
  const {
    forceSendBursts,
    dispatchingMessages,
    waitingForBackgroundWorkReason,
    backgroundTaskInFlight,
    userSendInterruption,
    replaceProviderTurn,
    projectStorageCleanupEligibility,
  } = turnControl;

  const pauseThreadForProviderAuthenticationFailure = Effect.fn(
    "pauseThreadForProviderAuthenticationFailure",
  )(function* (input: {
    readonly thread: OrchestrationThreadShell;
    readonly detail: string;
    readonly createdAt: string;
  }) {
    const providerInstanceId =
      input.thread.session?.providerInstanceId ?? input.thread.modelSelection.instanceId;
    // Stopped settles a running source turn as incomplete. The subsequent
    // error describes the pause without rewriting that turn to terminal error.
    yield* setThreadSession({
      threadId: input.thread.id,
      session: {
        ...(input.thread.session ?? {
          threadId: input.thread.id,
          providerName: null,
          providerInstanceId,
          runtimeMode: input.thread.runtimeMode,
        }),
        status: "stopped",
        activeTurnId: null,
        lastError: input.detail,
        updatedAt: input.createdAt,
      },
      createdAt: input.createdAt,
    });
    yield* stopProviderSession({ threadId: input.thread.id }).pipe(
      Effect.catchCause((cause) =>
        Effect.logDebug("provider auth pause found no live session to stop", {
          threadId: input.thread.id,
          cause: Cause.pretty(cause),
        }),
      ),
    );
    yield* setThreadSession({
      threadId: input.thread.id,
      session: {
        ...(input.thread.session ?? {
          threadId: input.thread.id,
          providerName: null,
          providerInstanceId,
          runtimeMode: input.thread.runtimeMode,
        }),
        status: "error",
        activeTurnId: null,
        lastError: input.detail,
        updatedAt: input.createdAt,
      },
      createdAt: input.createdAt,
    });
    // Replace any cached authenticated snapshot with a fresh health probe so
    // usage disappears immediately and the post-login transition is real.
    yield* providerRegistry.refreshInstance(providerInstanceId).pipe(Effect.asVoid);
  });

  const messageDeliveryRecorded = (
    thread: OrchestrationThread | undefined,
    messageId: MessageId,
  ): boolean =>
    thread?.activities.some((activity) => {
      if (activity.kind !== "message.delivered") return false;
      const payload = activity.payload;
      return (
        typeof payload === "object" &&
        payload !== null &&
        "messageId" in payload &&
        payload.messageId === messageId
      );
    }) ?? false;

  /**
   * Dead-feed ceiling. Every projected message and activity bumps the thread
   * row's updatedAt, so a supervised turn whose shell fingerprint has not
   * moved at all in four minutes has a dead notification stream — providers
   * emit tool activity, deltas, and token counts far more often than that
   * while genuinely working.
   */
  const PROVIDER_SILENCE_RESTART_MS = options?.providerSilenceRestartMs ?? 240_000;
  // A turn that is actively running gets a much longer leash: a reasoning
  // model at high effort can think for many minutes while streaming nothing
  // at all — no deltas, no heartbeats — and killing that is executing a
  // healthy turn (observed live: a 12m33s turn died 4m01s after its last
  // tool event, mid-think, with zero assistant text to show for it). The
  // fast window continues to cover the state it was built for: a session
  // wedged in ready/idle with no active turn, which never thinks.
  const PROVIDER_MID_TURN_SILENCE_RESTART_MS = options?.providerMidTurnSilenceRestartMs ?? 900_000;

  const retryWorkAfter15Seconds = (reason: string) =>
    DateTime.now.pipe(
      Effect.map((now) => ({
        state: "sleeping" as const,
        nextAttemptAt: DateTime.formatIso(DateTime.add(now, { seconds: 15 })),
        reason,
      })),
    );

  /**
   * Failure-driven retry, as opposed to the uncapped progress-waits above.
   *
   * Deterministic failures — a broken build, a config that can never load —
   * fail identically on every attempt, and without a ceiling this loop
   * re-dispatched one dead turn every 15 seconds indefinitely, flapping the
   * session and stacking error activities the whole time. The obligation's
   * durable attempt counter survives restarts, so the cap holds across them.
   * Structured transient upstream failures take the separate unbounded path
   * below. Anything on this path still failing after that many round trips is
   * deterministic or unclassified and needs a human, not another retry.
   */
  const MAX_FAILURE_RETRY_ATTEMPTS = 8;
  /**
   * A failed turn whose history the provider will not take again gets a
   * fresh session on its retry instead of the same rejection. Deep Code's
   * `HTTP 413 … length limit exceeded` and Muse's `provider-private history
   * is incompatible with the active route` (both 2026-09-12) each burned
   * every retry the same way until this.
   */
  const historyRecoveriesByThread = new Map<string, Array<number>>();

  /**
   * Returns an outcome only when the history has been rejected too often in
   * the current window; otherwise it compacts or resets the history (see
   * `ProviderService.discardSessionHistory`), appends the matching notice,
   * and returns undefined so the caller schedules the ordinary retry.
   */
  const discardHistoryIfUnusable = Effect.fn("discardHistoryIfUnusable")(function* (
    input: { readonly threadId: ThreadId; readonly obligation: ThreadWorkObligation },
    detail: string,
  ) {
    if (!isHistoryUnusableFailure(detail)) return undefined;
    const sourceMessageId = activeTurnMessageIdFromSourceTurnId(input.obligation.sourceTurnId);
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const key = String(input.threadId);
    for (const [entryKey, timestamps] of historyRecoveriesByThread) {
      const active = timestamps.filter((at) => nowMs - at < HISTORY_RECOVERY_WINDOW_MS);
      if (active.length === 0) {
        historyRecoveriesByThread.delete(entryKey);
      } else if (active.length !== timestamps.length) {
        historyRecoveriesByThread.set(entryKey, active);
      }
    }
    const recent = historyRecoveriesByThread.get(key) ?? [];
    const thread = yield* resolveThread(input.threadId);
    const oversized = thread
      ? describeOversizedToolResult(activitiesSinceHistoryRecovery(thread.activities))
      : undefined;
    const reason = oversized
      ? `${detail} The last tool result before the failure was ${oversized}, which is larger than the model's context window on its own.`
      : detail;
    // The feed rows are the durable count (they survive a restart of this
    // process); the in-memory list covers rows the bounded snapshot dropped.
    const recoveriesInFeed = (thread?.activities ?? []).filter((activity) => {
      if (
        activity.kind !== PROVIDER_HISTORY_RESET_ACTIVITY_KIND &&
        activity.kind !== PROVIDER_HISTORY_COMPACTED_ACTIVITY_KIND
      ) {
        return false;
      }
      const at = Date.parse(activity.createdAt);
      return Number.isFinite(at) && Math.abs(nowMs - at) < HISTORY_RECOVERY_WINDOW_MS;
    }).length;
    const recoveriesInWindow = Math.max(recent.length, recoveriesInFeed);
    if (recoveriesInWindow >= MAX_HISTORY_RECOVERIES_PER_WINDOW) {
      const minutes = Math.round(HISTORY_RECOVERY_WINDOW_MS / 60_000);
      const gaveUp: ThreadWorkExecutionOutcome = {
        state: "cancelled" as const,
        reason: `Gave up after ${recoveriesInWindow} context recoveries in ${minutes} minutes: the provider rejected the conversation again each time. ${reason}${oversized ? " Shrink that input (read it in slices, or downscale the image) before resuming." : ""}`,
      };
      return gaveUp;
    }
    if (thread && freshSessionOverflowed(thread)) {
      yield* Effect.logWarning("provider.history-unusable.fresh-session-overflow", {
        threadId: input.threadId,
        detail,
      });
      const futile: ThreadWorkExecutionOutcome = {
        state: "cancelled" as const,
        reason: FRESH_SESSION_OVERFLOW_REASON,
      };
      return futile;
    }
    const outcome = yield* providerService
      .discardSessionHistory({ threadId: input.threadId, sourceMessageId, reason })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("provider.history-unusable.discard-failed", {
            threadId: input.threadId,
            cause: Cause.pretty(cause),
          }).pipe(Effect.as(false as const)),
        ),
      );
    yield* Effect.logWarning("provider.history-unusable", {
      threadId: input.threadId,
      detail,
      outcome,
      sourceMessageId,
    });
    if (outcome === false) return undefined;
    recent.push(nowMs);
    historyRecoveriesByThread.set(key, recent);
    // Ingestion hides the provider's raw "Prompt too long" card because this
    // recovery owns the failure; this row is what the user sees instead.
    const createdAt = yield* nowIso;
    const { commandId, eventId } = yield* Effect.all({
      commandId: serverCommandId("provider-history-recovery-activity"),
      eventId: serverEventId(),
    });
    yield* orchestrationEngine
      .dispatch({
        type: "thread.activity.append",
        commandId,
        threadId: input.threadId,
        activity: {
          id: eventId,
          tone: "info",
          kind:
            outcome === "compacted"
              ? PROVIDER_HISTORY_COMPACTED_ACTIVITY_KIND
              : PROVIDER_HISTORY_RESET_ACTIVITY_KIND,
          summary:
            outcome === "compacted"
              ? PROVIDER_HISTORY_COMPACTED_SUMMARY
              : PROVIDER_HISTORY_RESET_SUMMARY,
          payload: {
            detail: reason,
            sourceMessageId,
            recoveriesInWindow: recoveriesInWindow + 1,
          },
          turnId: null,
          createdAt,
        },
        createdAt,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("provider.history-unusable.notice-failed", {
            threadId: input.threadId,
            cause: Cause.pretty(cause),
          }),
        ),
      );
    return undefined;
  });

  const retryFailureWork = (
    reason: string,
    attempt: number,
  ): Effect.Effect<ThreadWorkExecutionOutcome> =>
    isTerminalProviderRefusal(reason)
      ? Effect.succeed({ state: "cancelled" as const, reason })
      : attempt >= MAX_FAILURE_RETRY_ATTEMPTS
        ? Effect.succeed({
            state: "cancelled" as const,
            reason: `Gave up after ${attempt} failed attempts: ${reason}`,
          })
        : retryWorkAfter15Seconds(reason);

  /**
   * A structured transient upstream failure (5xx, socket error, or the
   * provider's own `isRetryable`) is retried silently with exponential
   * backoff for a couple of minutes. After that the thread pauses and the
   * person chooses: resume, another model, or another account.
   */
  const retryTransientUpstreamWork = (
    input: { readonly threadId: ThreadId },
    reason: string,
    attempt: number,
  ): Effect.Effect<ThreadWorkExecutionOutcome> =>
    Effect.gen(function* () {
      if (!shouldRetryTransientUpstream(attempt)) {
        return {
          state: "cancelled" as const,
          reason: `Gave up after ${attempt} failed attempts: ${reason}`,
        };
      }
      const now = yield* DateTime.now;
      return {
        state: "sleeping" as const,
        nextAttemptAt: DateTime.formatIso(
          DateTime.add(now, { milliseconds: transientUpstreamRetryDelayMs(attempt) }),
        ),
        reason,
        retainedRuntimePhase: "provider-retrying" as const,
      };
    });

  const syntheticDispatchAdmission = (
    obligation: ThreadWorkObligation,
    sourceMessageId?: MessageId,
  ) =>
    Effect.gen(function* () {
      const admitted = yield* threadWorkObligations.tryAdmitSyntheticDispatch({
        obligationId: obligation.obligationId,
        expectedAttempt: obligation.attempt,
        ...(sourceMessageId === undefined ? {} : { sourceMessageId }),
        updatedAt: yield* nowIso,
      });
      return admitted;
    }).pipe(
      Effect.mapError(
        (error) =>
          new ProviderAdapterRequestError({
            provider: "t3",
            method: "thread-work/synthetic-dispatch-admission",
            detail: "Could not persist the synthetic provider-dispatch admission marker.",
            failureKind: "retryable-upstream",
            cause: error,
          }),
      ),
      Effect.flatMap((admitted) =>
        admitted
          ? Effect.void
          : Effect.fail(
              new ProviderAdapterRequestError({
                provider: "t3",
                method: SYNTHETIC_DISPATCH_SUPERSEDED_METHOD,
                detail: "A later real user turn superseded this synthetic dispatch.",
              }),
            ),
      ),
    );

  const recoverThreadWorkFailure = (
    threadId: ThreadId,
    cause: Cause.Cause<unknown>,
    attempt: number,
  ): Effect.Effect<ThreadWorkExecutionOutcome, never> => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
    const detail = formatFailureDetail(cause);
    if (isSyntheticDispatchSuperseded(cause)) {
      return Effect.succeed({
        state: "cancelled" as const,
        reason: "a later user turn won before native synthetic dispatch",
      });
    }
    if (isProviderAuthenticationFailure(detail)) {
      return Effect.succeed({ state: "blocked-authentication" as const, reason: detail });
    }
    // The provider has tripped its own breaker and says retrying cannot work
    // until a human intervenes. Re-attempting it every 15s just republished
    // "Provider turn start failed" under a permanent "Auto-resuming thread…",
    // with nothing for the user to cancel. Retire the obligation instead: the
    // error stays visible and the next real message starts a turn normally.
    if (isTerminalProviderRefusal(detail)) {
      return Effect.succeed({ state: "cancelled" as const, reason: detail });
    }
    if (isLocalProviderResumeTimeout(cause) || isProviderContextRecoveryRequired(cause)) {
      return retryFailureWork(
        `Provider context recovery is ready for a bounded retry: ${detail}`,
        attempt,
      );
    }
    // The adapter has already closed and reaped this local provider process.
    // Retrying here would only start another worker and wait out the same
    // control-plane timeout again. The failed message remains visible and a
    // deliberate user retry starts a clean session after they have had a
    // chance to resolve host pressure or inspect diagnostics.
    if (isLocalProviderControlPlaneTimeout(cause)) {
      return Effect.succeed({
        state: "cancelled" as const,
        reason: `Provider startup timed out and its worker was stopped: ${detail}`,
      });
    }
    return isRetryableUpstreamFailure(cause)
      ? retryTransientUpstreamWork({ threadId }, detail, attempt)
      : retryFailureWork(detail, attempt);
  };

  const getPersistedProviderTurnForMessage = (threadId: ThreadId, messageId: MessageId) =>
    projectionSnapshotQuery.getThreadProviderTurnForMessage === undefined
      ? Effect.succeed(Option.none())
      : projectionSnapshotQuery.getThreadProviderTurnForMessage(threadId, messageId);

  const getPersistedProviderTurnById = (threadId: ThreadId, turnId: TurnId) =>
    projectionSnapshotQuery.getThreadProviderTurnById === undefined
      ? Effect.succeed(Option.none())
      : projectionSnapshotQuery.getThreadProviderTurnById(threadId, turnId);

  /** Whether the live provider session is running exactly this turn now. */
  const liveProviderRunsTurn = (threadId: ThreadId, turnId: TurnId) =>
    providerService.listSessions().pipe(
      Effect.map((sessions) => {
        const live = sessions.find((session) => session.threadId === threadId);
        return live?.status === "running" && live.activeTurnId === turnId;
      }),
      Effect.orElseSucceed(() => false),
    );

  const waitForProviderTurnTerminal = Effect.fn("waitForProviderTurnTerminal")(function* (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
    readonly attempt: number;
    /**
     * Require the turn to have produced output before accepting it as done.
     * Set for resumes: an upstream request that times out ends the turn
     * "successfully" with nothing in it, and accepting that retires the
     * obligation for a resume that never happened.
     */
    readonly requireTurnOutput?: boolean;
    /**
     * The turn this attempt itself sent, if any. A stopped/interrupted
     * session row with no active turn may predate it (see the session check
     * below). Leave unset when waiting behind a turn that was already
     * running: a provider can keep listing a turn it has ended.
     */
    readonly sentTurnId?: TurnId | undefined;
    readonly obligation: ThreadWorkObligation;
  }) {
    let lastShellFingerprint = "";
    let lastShellChangeAtMs = Number.NaN;
    // Whether this wait has handed its provider slot back while a person
    // answers. Released on every exit below, so a turn that ends while the
    // prompt is still up cannot leak the parked state.
    let admissionParked = false;
    while (true) {
      const shell = yield* projectionSnapshotQuery
        .getThreadShellById(input.threadId)
        .pipe(Effect.map(Option.getOrUndefined));
      if (!shell) {
        return { state: "cancelled" as const, reason: "thread disappeared" };
      }

      const latestTurn = shell.latestTurn;
      // A successor turn can start before the obligation supervising the
      // original observes its completion. Once that happens
      // `shell.latestTurn` points at the successor forever. Read the exact
      // awaited row only on that uncommon mismatch path; the normal 100ms
      // poll remains a single lightweight shell query.
      const awaitedTurn =
        latestTurn?.turnId === input.turnId
          ? latestTurn
          : yield* getPersistedProviderTurnById(input.threadId, input.turnId).pipe(
              Effect.map(Option.getOrUndefined),
            );
      if (awaitedTurn !== undefined) {
        if (awaitedTurn.state === "completed") {
          if (input.requireTurnOutput === true) {
            // Runs once, when the turn settles — not on every 100ms poll.
            const settledThread = yield* resolveThread(input.threadId);
            if (settledThread && !providerTurnProducedOutput(settledThread, input.turnId)) {
              return yield* retryFailureWork(
                "resume turn completed without producing any output",
                input.attempt,
              );
            }
          }
          return { state: "completed" as const };
        }
        if (awaitedTurn.state === "interrupted") {
          return { state: "cancelled" as const, reason: "turn was interrupted" };
        }
        if (awaitedTurn.state === "incomplete" || awaitedTurn.state === "error") {
          // A mismatched latest turn belongs to a successor session. Do not
          // attribute that successor's error text to the turn being awaited.
          const detail =
            latestTurn?.turnId === input.turnId
              ? (shell.session?.lastError ?? `provider turn became ${awaitedTurn.state}`)
              : `provider turn became ${awaitedTurn.state}`;
          if (isProviderAuthenticationFailure(detail)) {
            return { state: "blocked-authentication" as const, reason: detail };
          }
          if (
            latestTurn?.turnId === input.turnId &&
            shell.session?.failureKind === "retryable-upstream"
          ) {
            return yield* retryTransientUpstreamWork(input, detail, input.attempt);
          }
          const historyOutcome = yield* discardHistoryIfUnusable(input, detail);
          const supervisedOutcome =
            historyOutcome ?? (yield* retryFailureWork(detail, input.attempt));
          if (
            supervisedOutcome.state === "cancelled" &&
            latestTurn?.turnId === input.turnId &&
            shell.session?.lastError == null
          ) {
            // Ingestion withholds the session error while deferred recovery
            // is live. When these retries give up, land the thread in a
            // failed session instead of idling on a stale running row.
            // Sessions that already carry an error keep it: this only
            // backstops the suppressed write, and never overwrites the
            // richer adapter text with the generic supervision detail.
            const failedAt = yield* nowIso;
            yield* setThreadSessionErrorOnTurnStartFailure({
              threadId: input.threadId,
              detail: `Provider turn failed repeatedly and automatic recovery gave up: ${detail}`,
              failureKind: null,
              createdAt: failedAt,
            }).pipe(
              Effect.catchCause((recoveryCause) =>
                Effect.logWarning(
                  "provider command reactor failed to record supervised turn give-up",
                  {
                    threadId: input.threadId,
                    cause: Cause.pretty(recoveryCause),
                  },
                ),
              ),
            );
          }
          return supervisedOutcome;
        }
      }

      if (shell.session?.failureKind === "retryable-upstream") {
        return yield* retryTransientUpstreamWork(
          input,
          shell.session.lastError ?? "retryable upstream provider failure",
          input.attempt,
        );
      }

      if (shell.session?.status === "error") {
        const detail = shell.session.lastError ?? "provider turn failed";
        if (isProviderAuthenticationFailure(detail)) {
          return { state: "blocked-authentication" as const, reason: detail };
        }
        const historyOutcome = yield* discardHistoryIfUnusable(input, detail);
        if (historyOutcome !== undefined) return historyOutcome;
        return yield* retryFailureWork(detail, input.attempt);
      }
      if (
        shell.session?.activeTurnId === null &&
        (shell.session.status === "stopped" || shell.session.status === "interrupted") &&
        // The row can still describe the turn stopped just before this one
        // was sent: "Stop and send now" interrupts, then starts the queued
        // message, and the new turn's start is projected a moment later.
        // Settling here cancelled a turn the provider was running, and the
        // cancellation dropped the pending row ingestion needed to accept
        // that turn's start, so the chat sat "interrupted" while the agent
        // kept working. Ask the provider: a real Stop closes or idles it.
        !(
          input.sentTurnId !== undefined &&
          (yield* liveProviderRunsTurn(input.threadId, input.sentTurnId))
        )
      ) {
        return {
          state: "cancelled" as const,
          reason: `provider session ${shell.session.status}`,
        };
      }

      // Watchdog: a provider that stops emitting entirely mid-turn (dropped
      // notification stream, wedged emitter) leaves this loop waiting forever
      // while the claim heartbeat keeps the thread locked. Every projected
      // message and activity bumps the shell's timestamps, so a frozen shell
      // fingerprint on a "running" session is a dead feed, not a thinking
      // model — restart the session and let resume reconcile from the
      // provider's own record. (An earlier version watched the directory's
      // lastSeenAt, which does NOT move during streaming, and executed
      // healthy four-minute turns.)
      const shellFingerprint = [
        shell.updatedAt,
        shell.session?.updatedAt ?? "",
        shell.session?.status ?? "",
        shell.session?.activeTurnId ?? "",
        latestTurn?.state ?? "",
      ].join("|");
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      // A question on the screen is not a dead feed. While a turn waits on
      // a person, the provider emits nothing by design: Claude's
      // `canUseTool` promise is parked inside the SDK, so no messages, no
      // heartbeats, and a frozen shell. The watchdog read that as death and
      // stopped the session out from under the prompt — which threw away
      // the in-memory callback, so the answer came back "Stale pending
      // user-input request", the card vanished mid-read, and the resumed
      // turn eventually died as "Request timed out".
      //
      // Parking also hands the concurrency slot back: the obligation stays
      // `executing` for however long the person takes (the durable
      // waiting-user-input state needs a callback the Claude adapter cannot
      // rebuild), and holding the per-provider budget that whole time
      // starved every other thread on that provider.
      const awaitingHuman = shell.hasPendingUserInput || shell.hasPendingApprovals;
      if (awaitingHuman !== admissionParked) {
        admissionParked = awaitingHuman;
        yield* threadWorkScheduler.setAdmissionParked({
          threadId: input.threadId,
          parked: awaitingHuman,
        });
      }
      if (awaitingHuman) {
        // Keep the silence clock from accruing across the wait, so an
        // answer at minute 30 does not land on an already-doomed turn.
        lastShellChangeAtMs = nowMs;
        yield* Effect.sleep(Duration.millis(100));
        continue;
      }
      const midTurn =
        shell.session?.status === "running" && shell.session.activeTurnId === input.turnId;
      const silenceRestartMs = midTurn
        ? PROVIDER_MID_TURN_SILENCE_RESTART_MS
        : PROVIDER_SILENCE_RESTART_MS;
      if (shellFingerprint !== lastShellFingerprint || !Number.isFinite(lastShellChangeAtMs)) {
        lastShellFingerprint = shellFingerprint;
        lastShellChangeAtMs = nowMs;
      } else if (nowMs - lastShellChangeAtMs > silenceRestartMs) {
        // Deliberately NOT gated on a "running" session. A session that settles
        // to "ready"/"idle" with no active turn, while this turn never reached
        // a terminal latestTurn, matches none of the exits above: not an error,
        // not stopped/interrupted. Gating the watchdog on "running" left that
        // state spinning here at 10Hz forever while the claim heartbeat renewed
        // the lease, and — because the scheduler admits one active obligation
        // per thread — every later send on the thread starved in "pending" with
        // no error anywhere. Every terminal status already returns earlier, so
        // anything still here is non-terminal and a frozen fingerprint means a
        // dead feed regardless of which non-terminal status it froze in.
        //
        // A frozen SHELL is not a dead FEED, though: a long-running tool call
        // emits only 30-second provider heartbeats, none of which touch the
        // projected shell. Killing the session on shell silence alone
        // executed an 11-minute APK build mid-flight ("Session stopped",
        // command failed, turn interrupted). Consult the in-memory runtime
        // liveness the scheduler keeps from ingestion's observations, and
        // only declare death when the provider itself has also gone quiet.
        const livenessAt = yield* threadWorkScheduler
          .runtimeLivenessAt(input.threadId)
          .pipe(Effect.map(Option.getOrUndefined));
        if (livenessAt !== undefined && nowMs - livenessAt <= silenceRestartMs) {
          lastShellChangeAtMs = livenessAt;
        } else {
          const silentForMs = nowMs - lastShellChangeAtMs;
          yield* Effect.logWarning("thread-work.turn-wait.provider-silent", {
            threadId: input.threadId,
            turnId: input.turnId,
            silentForMs,
            lastRuntimeEventAgoMs: livenessAt === undefined ? null : nowMs - livenessAt,
          });
          yield* appendProviderSilenceRestartNotice({
            threadId: input.threadId,
            turnId: input.turnId,
            silentForMs,
          });
          yield* stopProviderSession({ threadId: input.threadId }).pipe(Effect.ignore);
          return yield* retryWorkAfter15Seconds(
            "provider went silent mid-turn; restarting the session",
          );
        }
      }

      yield* Effect.sleep(Duration.millis(100));
    }
  });

  /**
   * Silent-retry budget for failures that recover on a fresh attempt without
   * moving providers. A DeepCode turn that still overflows after shrinking
   * twice, or a Muse host that stalls twice in a row, is deterministic —
   * record it and stop instead of looping all day.
   */
  const DEFERRED_RETRY_MAX_ATTEMPTS = 2;

  /** Puts the silence restart in the thread instead of only the server log. */
  const appendProviderSilenceRestartNotice = Effect.fn("appendProviderSilenceRestartNotice")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly turnId: TurnId | undefined;
      readonly silentForMs: number;
    }) {
      const createdAt = yield* nowIso;
      const { commandId, eventId } = yield* Effect.all({
        commandId: serverCommandId("provider-silence-restart-activity"),
        eventId: serverEventId(),
      });
      yield* orchestrationEngine
        .dispatch({
          type: "thread.activity.append",
          commandId,
          threadId: input.threadId,
          activity: {
            id: eventId,
            tone: "info",
            kind: PROVIDER_SILENCE_RESTART_ACTIVITY_KIND,
            summary: providerSilenceRestartSummary(input.silentForMs),
            payload: { silentForMs: input.silentForMs },
            turnId: input.turnId ?? null,
            createdAt,
          },
          createdAt,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("provider.silence-restart.notice-failed", {
              threadId: input.threadId,
              cause,
            }),
          ),
        );
    },
  );

  const recordActiveTurnFailure = Effect.fn("recordActiveTurnFailure")(function* (input: {
    readonly threadId: ThreadId;
    /** The user message whose delivery failed, for clients to relabel it. */
    readonly messageId?: MessageId;
    /** True when this failure ended the delivery rather than scheduling a retry. */
    readonly deliveryCancelled?: boolean;
    readonly detail: string;
    readonly failureKind: "local-control-timeout" | "retryable-upstream" | null;
    readonly createdAt: string;
    readonly originalDetail?: string;
  }) {
    yield* setThreadSessionErrorOnTurnStartFailure({
      threadId: input.threadId,
      detail: input.detail,
      failureKind: input.failureKind,
      createdAt: input.createdAt,
    }).pipe(
      Effect.flatMap(() =>
        appendProviderFailureActivity({
          threadId: input.threadId,
          kind: "provider.turn.start.failed",
          summary: "Provider turn start failed",
          detail: input.detail,
          turnId: null,
          createdAt: input.createdAt,
          ...(input.messageId === undefined
            ? {}
            : {
                delivery: {
                  messageId: input.messageId,
                  cancelled: input.deliveryCancelled === true,
                },
              }),
        }),
      ),
      Effect.catchCause((recoveryCause) =>
        Effect.logWarning("provider command reactor failed to record durable turn failure", {
          threadId: input.threadId,
          cause: Cause.pretty(recoveryCause),
          originalDetail: input.originalDetail ?? input.detail,
        }),
      ),
    );
  });

  const recoverActiveTurnFailure = (input: {
    readonly context: TurnStartRequestedPayload;
    readonly cause: Cause.Cause<unknown>;
    readonly attempt: number;
  }): Effect.Effect<ThreadWorkExecutionOutcome, never> =>
    Effect.gen(function* () {
      if (Cause.hasInterruptsOnly(input.cause)) return yield* Effect.interrupt;
      if (isSyntheticDispatchSuperseded(input.cause)) {
        return {
          state: "cancelled" as const,
          reason: "a later user turn won before native synthetic dispatch",
        };
      }
      const detail = formatFailureDetail(input.cause);
      if (
        isLocalProviderResumeTimeout(input.cause) ||
        isProviderContextRecoveryRequired(input.cause)
      ) {
        return yield* retryFailureWork(
          `Provider context recovery is ready for a bounded retry: ${detail}`,
          input.attempt,
        );
      }
      const thread = yield* resolveThread(input.context.threadId).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      // A message sent again goes on the thread's selection, not the one its
      // turn-start recorded.
      const followsThread =
        deliveryFollowsThreadSelection(input.context.threadId, input.context.messageId) !==
        undefined;
      const requestedInstanceId = followsThread
        ? thread?.modelSelection.instanceId
        : input.context.modelSelection?.instanceId;
      // The accepted provider selection is persisted only after sendTurn
      // succeeds. Until then, a different instance in the turn-start context
      // is an attempted handoff. Retrying a rejected handoff cannot repair
      // validation, credentials, or a failed target process; it only leaves
      // the original user's message permanently queued and stacks identical
      // failure activities. A switch failure is therefore terminal after its
      // first durable error, while ordinary same-provider recovery keeps its
      // existing retry policy.
      const manualProviderSwitchFailed =
        requestedInstanceId !== undefined &&
        thread !== undefined &&
        requestedInstanceId !== thread.modelSelection.instanceId;
      if (isRetryableUpstreamFailure(input.cause) && !manualProviderSwitchFailed) {
        return yield* retryTransientUpstreamWork(
          { threadId: input.context.threadId },
          detail,
          input.attempt,
        );
      }
      // A failure a fresh attempt repairs stays silent while the attempts
      // last, and pauses the thread exactly once when they run out.
      const attemptedInstanceId = requestedInstanceId ?? thread?.modelSelection.instanceId;
      if (!manualProviderSwitchFailed && attemptedInstanceId !== undefined) {
        const attempted = (yield* providerRegistry.getProviders).find(
          (provider) => provider.instanceId === attemptedInstanceId,
        );
        const deferred =
          attempted === undefined
            ? null
            : classifyDeferredRecoveryFailure({ driver: attempted.driver, message: detail });
        if (deferred !== null) {
          if (input.attempt < DEFERRED_RETRY_MAX_ATTEMPTS) {
            return yield* retryFailureWork(detail, input.attempt);
          }
          yield* recordActiveTurnFailure({
            threadId: input.context.threadId,
            messageId: input.context.messageId,
            deliveryCancelled: true,
            detail,
            failureKind: null,
            createdAt: yield* nowIso,
            originalDetail: Cause.pretty(input.cause),
          });
          return { state: "cancelled" as const, reason: detail };
        }
      }
      const outcome: ThreadWorkExecutionOutcome = manualProviderSwitchFailed
        ? { state: "cancelled", reason: `Provider switch failed: ${detail}` }
        : isProviderRequestValidationFailure(input.cause) ||
            findProviderAdapterRequestError(input.cause)?.method === "model.policy"
          ? { state: "cancelled", reason: `Provider rejected the request as invalid: ${detail}` }
          : yield* recoverThreadWorkFailure(input.context.threadId, input.cause, input.attempt);
      const failedAt = yield* nowIso;
      yield* recordActiveTurnFailure({
        threadId: input.context.threadId,
        messageId: input.context.messageId,
        deliveryCancelled: outcome.state === "cancelled",
        detail,
        failureKind: isLocalProviderControlPlaneTimeout(input.cause)
          ? "local-control-timeout"
          : isRetryableUpstreamFailure(input.cause)
            ? "retryable-upstream"
            : null,
        createdAt: failedAt,
        originalDetail: Cause.pretty(input.cause),
      });
      return outcome;
    });

  const executeActiveTurnRecovery = (
    obligation: ThreadWorkObligation,
    admissionSourceMessageId?: MessageId,
  ): Effect.Effect<ThreadWorkExecutionOutcome, never> =>
    Effect.gen(function* () {
      yield* Effect.logDebug("thread-work.active-turn.begin", {
        obligationId: obligation.obligationId,
        threadId: obligation.threadId,
        attempt: obligation.attempt,
      });
      const messageId = activeTurnMessageIdFromSourceTurnId(obligation.sourceTurnId);
      if (messageId === null) {
        return { state: "cancelled" as const, reason: "invalid turn-start work identity" };
      }
      if (pendingForks.has(String(obligation.threadId))) {
        // Hand the claim back rather than hold it: settling the fork re-arms
        // it, and the next claim starts from the copied context.
        const held = forkHeldDeliveries.get(String(obligation.threadId)) ?? new Set<string>();
        held.add(obligation.obligationId);
        forkHeldDeliveries.set(String(obligation.threadId), held);
        return {
          state: "sleeping" as const,
          nextAttemptAt: DateTime.formatIso(DateTime.add(yield* DateTime.now, { seconds: 1 })),
          reason: PENDING_FORK_DELIVERY_REASON,
        };
      }
      const recoveryMessageId = MessageId.make(
        `active-turn-recovery-delivery:${obligation.threadId}:${messageId}`,
      );

      const [thread, context, recoveryTurn] = yield* Effect.all([
        resolveThread(obligation.threadId),
        getPersistedTurnStartContext(obligation.threadId, messageId).pipe(
          Effect.map(Option.getOrUndefined),
        ),
        getPersistedProviderTurnForMessage(obligation.threadId, recoveryMessageId).pipe(
          Effect.map(Option.getOrUndefined),
        ),
      ]);
      if (!thread) {
        return { state: "cancelled" as const, reason: "turn-start context disappeared" };
      }
      if (!context || context.payload.messageId !== messageId) {
        // The boot backfill creates a startup-resume obligation from the
        // settled turn alone; its synthetic message and turn-start land a
        // moment later, when the resume coordinator dispatches them. Claiming
        // inside that window used to cancel the obligation outright — and the
        // projector then swallowed the incoming turn-start as a duplicate of
        // the row we had just killed (it only checks that a row exists, not
        // that it is still live). Both sides deferred to each other, the
        // resume never ran, and the thread sat dead until someone typed.
        // Retry instead; the attempt cap still terminates a context that
        // genuinely vanished.
        return yield* retryFailureWork(
          "turn-start context has not been projected yet",
          obligation.attempt,
        );
      }
      if (thread.settledOverride === "settled") {
        return { state: "cancelled" as const, reason: "thread was settled" };
      }
      const storageCleanup = isProjectStorageCleanupMessageId(messageId);
      if (storageCleanup) {
        if (thread.archivedAt !== null) {
          return { state: "cancelled" as const, reason: "thread was archived" };
        }
        const eligibility = yield* projectStorageCleanupEligibility(thread.id);
        if (eligibility === "ineligible") {
          return {
            state: "cancelled" as const,
            reason: "thread is no longer eligible for project storage cleanup",
          };
        }
        if (eligibility === "deferred") {
          return yield* retryWorkAfter15Seconds("waiting until the chat is available for cleanup");
        }
      }
      // No AGENT_STOP gate here, deliberately. Signing off ends the agent's
      // own loop; it does not un-send a message that is already queued. This
      // handler only ever DELIVERS a message that exists in the thread, so
      // cancelling here loses it outright — it stays "queued" in the UI and
      // never runs. Two ways that bit, both seen in production 2026-08-29:
      // a message typed while the agent was wrapping up (thread 66e462cc,
      // typed 00:08:34, that same turn signed off 00:08:36), and every
      // blocker-resolution notice, since a blocker leaves the thread signed
      // off by construction (thread ce4c14c6, queued 20:58:57, cancelled
      // 273ms later, never resumed). The sign-off gate belongs where a
      // resume is MINTED — executeStartupResume and executeAgentContinuation
      // both still refuse to invent one — not where queued work is handed
      // over.
      const sourceMessage = thread.messages.find((message) => message.id === messageId);
      const recoveryVerdict = classifyTurnStartRecovery({
        sourceMessage,
        messageId,
        hasLaterRealUserTurn: context.hasLaterRealUserTurn,
      });
      if (recoveryVerdict === "superseded") {
        return { state: "cancelled" as const, reason: "turn-start was superseded" };
      }
      // `sourceMessage === undefined` is exactly the `awaiting-projection`
      // case; it is repeated here only so the compiler can narrow below.
      if (recoveryVerdict === "awaiting-projection" || sourceMessage === undefined) {
        return yield* retryFailureWork(
          "source message has not been projected yet",
          obligation.attempt,
        );
      }

      const cleanupSourceTurnId = browserTabCleanupSourceTurnId({
        threadId: String(obligation.threadId),
        messageId: String(messageId),
      });
      if (
        cleanupSourceTurnId !== null &&
        thread.messages.some(
          (message) =>
            message.role === "assistant" &&
            !message.streaming &&
            String(message.turnId) === String(cleanupSourceTurnId) &&
            emittedAgentStop(message.text),
        )
      ) {
        // Ingestion normally prevents this synthetic turn from being
        // planned. This is the durable recovery backstop for a cleanup row
        // that was already persisted before the streamed stop won its race:
        // cancel housekeeping only, never a real queued user delivery.
        return {
          state: "cancelled" as const,
          reason: "browser cleanup source turn signed off with Agent stop",
        };
      }

      const provider = (yield* providerRegistry.getProviders).find(
        (candidate) => candidate.instanceId === obligation.providerInstanceId,
      );
      if (provider?.auth.status === "unauthenticated") {
        return {
          state: "blocked-authentication" as const,
          reason: "provider authentication required",
        };
      }

      const sessionsBeforeSend = yield* providerService.listSessions();
      const sessionBeforeSend = sessionsBeforeSend.find(
        (session) => session.threadId === obligation.threadId,
      );
      const runningBeforeSend =
        sessionBeforeSend?.status === "running" ? sessionBeforeSend : undefined;
      if (storageCleanup && runningBeforeSend) {
        return yield* retryWorkAfter15Seconds(ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON);
      }
      // A queued message's turn slot is bound to whichever turn the session
      // runs next, and a provider can start a turn on its own: Claude does
      // when background work it launched finishes. On 2026-11-13 (Windows,
      // thread 3a0a1937) such a turn began in the same millisecond the
      // previous one ended and took the slot of a message queued six minutes
      // earlier. This handler then read "my own turn is already live",
      // supervised that turn for nineteen minutes and retired the delivery
      // as completed; the message never reached Claude, and Send now later
      // found no live row to send. Trust the bound turn only once the
      // message is known to have been sent.
      const boundTurnIsAnotherTurn =
        context.providerTurnId !== null && (yield* heldMessageNeverSent({ thread, messageId }));
      if (boundTurnIsAnotherTurn) {
        yield* Effect.logWarning("thread-work.active-turn.held-slot-bound-to-other-turn", {
          obligationId: obligation.obligationId,
          threadId: obligation.threadId,
          messageId,
          boundTurnId: context.providerTurnId,
        });
      }
      const boundProviderTurnId = boundTurnIsAnotherTurn ? null : context.providerTurnId;
      const sourceTurnAlreadyStarted = boundProviderTurnId !== null;
      const heldDelivery = !sourceTurnAlreadyStarted && isHeldMessageId(messageId);
      const interruption =
        heldDelivery && !storageCleanup && sessionBeforeSend !== undefined
          ? yield* userSendInterruption(
              thread,
              sessionBeforeSend,
              runningBeforeSend?.activeTurnId,
              hasBackgroundHeldSelection(messageId) ? context.payload.modelSelection : undefined,
              sourceMessage.text,
            )
          : undefined;
      if (
        (interruption?.replacesSession || interruption?.providerCannotLiveSteer) &&
        !forceSendBursts.get(String(thread.id))?.messageIds.has(String(messageId)) &&
        (yield* backgroundTaskInFlight(thread)) !== null
      ) {
        return yield* retryWorkAfter15Seconds(waitingForBackgroundWorkReason);
      }
      if (interruption?.replacesSession && runningBeforeSend?.activeTurnId !== undefined) {
        yield* replaceProviderTurn(
          thread,
          runningBeforeSend,
          interruption.currentProviderInstanceId,
          runningBeforeSend.activeTurnId,
          messageId,
        );
        return yield* retryWorkAfter15Seconds("waiting for the previous provider turn to stop");
      }
      // Resumes are the case where an empty provider turn is indistinguishable
      // from success: nobody is watching the screen to notice that "resumed"
      // produced no words. A real user send does not need this — the person
      // who typed it can see that nothing came back and press enter again.
      const isResumeWork = obligation.kind === "startup-resume" || sourceTurnAlreadyStarted;
      if (runningBeforeSend?.activeTurnId !== undefined) {
        // Waiting to terminal is only a valid *outcome* for this obligation
        // when the running turn is our own message's turn (recovery found it
        // already live). For a queued delivery blocked behind someone else's
        // turn, adopting that turn's completion used to mark the delivery
        // "completed" without ever sending the message — a silent drop. Park
        // it as an uncapped progress-wait instead; normally the claim guard
        // keeps queued deliveries unclaimed while a supervisor row is active,
        // so this branch is a backstop for supervisor-less running turns.
        if (!sourceTurnAlreadyStarted) {
          if (interruption !== undefined) {
            const steerProviderInstanceId = interruption.currentProviderInstanceId;
            if (interruption.providerCannotLiveSteer) {
              // No channel to join the running turn. Stop it now so the
              // supervised wait below returns promptly and this message is
              // redelivered as the next turn, instead of sitting behind the
              // whole turn. Deep Code's `--exec` is the motivating case: a
              // correction typed mid-turn once waited sixteen minutes.
              yield* providerService
                .interruptTurn({
                  threadId: obligation.threadId,
                  turnId: runningBeforeSend.activeTurnId,
                })
                .pipe(
                  Effect.timeout("2 seconds"),
                  Effect.catchCause((cause) =>
                    Cause.hasInterruptsOnly(cause)
                      ? Effect.failCause(cause)
                      : Effect.logWarning("thread-work.active-turn.steer-stop-failed", {
                          threadId: obligation.threadId,
                          messageId,
                          turnId: runningBeforeSend.activeTurnId,
                          cause: Cause.pretty(cause),
                        }),
                  ),
                );
            } else {
              // Deliver into the live turn the way a mid-turn send would: the
              // person typed this while work was running and expects the model
              // to see it now, not when the agent loop eventually goes idle —
              // in an agent chat that is effectively never ("I literally
              // cannot send anything"). Fail closed back to waiting when the
              // provider cannot join the turn.
              const heldMessage = thread.messages.find((entry) => entry.id === messageId);
              const announceHandoff = heldMessage !== undefined && isHeldMessageId(messageId);
              if (announceHandoff) {
                yield* appendQueuedTurnHandoffActivity({
                  threadId: obligation.threadId,
                  turnId: runningBeforeSend.activeTurnId,
                  messageId,
                  kind: "provider.queue.steered",
                  createdAt: yield* nowIso,
                });
              }
              const steered =
                heldMessage === undefined
                  ? null
                  : yield* buildSendTurnRequestForThread({
                      threadId: obligation.threadId,
                      messageId,
                      messageText: heldMessage.text,
                      providerText: providerTextOf(heldMessage, obligation.threadId),
                      ...(heldMessage.attachments !== undefined &&
                      heldMessage.attachments.length > 0
                        ? { attachments: heldMessage.attachments }
                        : {}),
                      interactionMode: providerInteractionMode(context.payload.interactionMode),
                      liveSteerTarget: {
                        providerInstanceId: steerProviderInstanceId,
                        activeTurnId: runningBeforeSend.activeTurnId,
                      },
                      createdAt: context.payload.createdAt,
                    }).pipe(
                      Effect.flatMap((request) => sendTurnWithModelPolicy(request)),
                      // Say why it failed. This swallowed the cause silently and
                      // then retried every 15s forever, so a thread whose steer
                      // could never be accepted looked identical to one merely
                      // waiting its turn — 14 attempts over 3m36s on 2026-09-07
                      // with not one line explaining any of them, and the person
                      // gave up and pressed Stop.
                      Effect.tapCause((cause) =>
                        Cause.hasInterruptsOnly(cause)
                          ? Effect.void
                          : Effect.logWarning("thread-work.active-turn.steer-failed", {
                              threadId: obligation.threadId,
                              messageId,
                              attempt: obligation.attempt,
                              activeTurnId: runningBeforeSend.activeTurnId,
                              providerInstanceId: steerProviderInstanceId,
                              cause: Cause.pretty(cause),
                            }),
                      ),
                      Effect.orElseSucceed(() => null),
                    );
              if (heldMessage === undefined) {
                yield* Effect.logWarning("thread-work.active-turn.steer-message-missing", {
                  threadId: obligation.threadId,
                  messageId,
                  attempt: obligation.attempt,
                });
              }
              if (steered !== null) {
                yield* appendQueuedTurnPromotionActivity({
                  threadId: obligation.threadId,
                  turnId: steered.turnId,
                  messageIds: [messageId],
                  requestId: messageId,
                  createdAt: yield* nowIso,
                });
                return { state: "completed" as const };
              }
              if (announceHandoff) {
                yield* appendQueuedTurnHandoffActivity({
                  threadId: obligation.threadId,
                  turnId: runningBeforeSend.activeTurnId,
                  messageId,
                  kind: "provider.queue.steer-returned",
                  createdAt: yield* nowIso,
                });
              }
              // Steering failed. Fall through to supervising the blocking turn
              // rather than returning into a bare 15-second re-poll: that poll
              // only ever retried the same steer, so a thread whose steer can
              // never be accepted retried forever and the message was never
              // delivered at all — 14 attempts over 3m36s on 2026-09-07, ended
              // only by the person pressing Stop. Supervising waits for the
              // turn that is actually in the way and then re-attempts the
              // delivery, which is what the composer already promises: "sends
              // together when background work finishes".
            }
          }
          // Supervise the blocking turn instead of blind-polling behind it.
          // A bare 15-second re-poll has no silence detection, so a provider
          // that wedges mid-turn parks this delivery forever: the loop below
          // is the only place the silence watchdog runs, and never entering it
          // means a hung upstream request is never noticed, never restarted,
          // and — because the scheduler admits one active obligation per
          // thread — every later send on the thread starves behind it.
          // Leave a durable marker first: a Stop (or a provider handoff)
          // sweeping this thread must hand this claim back to pending
          // rather than cancel it with the blocking turn, because our
          // message has not been sent. Best-effort — a failed mark only
          // costs the message its protection from that sweep.
          yield* threadWorkObligations
            .markExecutingReason({
              obligationId: obligation.obligationId,
              expectedAttempt: obligation.attempt,
              blockedReason: ACTIVE_TURN_DELIVERY_QUEUED_BEHIND_TURN_REASON,
              updatedAt: yield* nowIso,
            })
            .pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause)
                  : Effect.logWarning("thread-work.active-turn.queued-marker-failed", {
                      obligationId: obligation.obligationId,
                      threadId: obligation.threadId,
                      cause: Cause.pretty(cause),
                    }),
              ),
            );
          const blocking = yield* waitForProviderTurnTerminal({
            obligation,
            threadId: obligation.threadId,
            turnId: runningBeforeSend.activeTurnId,
            attempt: obligation.attempt,
          });
          // Never adopt the blocking turn's completion as our own — our
          // message still has not been sent. Re-attempt the delivery, but
          // propagate anything non-completed (auth block, watchdog restart)
          // unchanged so those signals are not swallowed.
          if (blocking.state === "cancelled") {
            // The blocking turn was interrupted or its session stopped.
            // That ends *that* turn; it does not un-send this message,
            // which the user still sees as queued. Cancelling here lost it
            // for good (thread 3112ffe4, 2026-09-02). Only a vanished
            // thread retires the delivery.
            const stillExists = yield* resolveThread(obligation.threadId);
            if (!stillExists || stillExists.settledOverride === "settled") return blocking;
            // Ending again means the provider still lists the turn it already
            // ended, so the next attempt meets the same turn. Retrying every
            // second then only spins: 317 attempts in 12 minutes on
            // 2026-10-11, each a failed steer, while the person watched
            // "Waiting to retry".
            const endedBefore =
              obligation.blockedReason?.startsWith(BLOCKING_TURN_ENDED_REASON_PREFIX) === true;
            if (endedBefore) {
              yield* Effect.logWarning("thread-work.active-turn.ended-turn-still-listed", {
                threadId: obligation.threadId,
                messageId,
                turnId: runningBeforeSend.activeTurnId,
                attempt: obligation.attempt,
              });
              yield* stopProviderSession({
                threadId: obligation.threadId,
                ...(runningBeforeSend.providerInstanceId !== undefined
                  ? {
                      expectedSession: {
                        providerInstanceId: runningBeforeSend.providerInstanceId,
                        createdAt: runningBeforeSend.createdAt,
                      },
                    }
                  : {}),
              }).pipe(
                Effect.timeout("10 seconds"),
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.failCause(cause)
                    : Effect.logWarning("thread-work.active-turn.ended-turn-stop-failed", {
                        threadId: obligation.threadId,
                        messageId,
                        turnId: runningBeforeSend.activeTurnId,
                        cause: Cause.pretty(cause),
                      }),
                ),
              );
            }
            const retryAt = yield* DateTime.now;
            return {
              state: "sleeping" as const,
              nextAttemptAt: DateTime.formatIso(
                DateTime.add(retryAt, {
                  seconds: endedBefore ? BLOCKING_TURN_STILL_LISTED_RETRY_SECONDS : 1,
                }),
              ),
              reason: `${BLOCKING_TURN_ENDED_REASON_PREFIX}${blocking.reason ?? "cancelled"}) before the queued message was delivered; redelivering`,
            };
          }
          if (blocking.state !== "completed") return blocking;
          return yield* retryWorkAfter15Seconds(
            "waiting for the active turn to finish before delivering the queued message",
          );
        }
        return yield* waitForProviderTurnTerminal({
          obligation,
          threadId: obligation.threadId,
          turnId: runningBeforeSend.activeTurnId,
          attempt: obligation.attempt,
          requireTurnOutput: isResumeWork,
        });
      }

      // A resume whose provider turn "completed" while emitting nothing at
      // all did not resume anything — an upstream request that times out
      // ends the turn successfully with an empty body. Accepting that here
      // retires the obligation, and the one-resume-per-source-turn key then
      // blocks any further attempt, so the thread sits dead wearing a resume
      // badge it never earned. Fall through and re-nudge the provider
      // instead; `retryFailureWork`'s cap still stops this eventually.
      const persistedWorkTurn =
        recoveryTurn ??
        (boundProviderTurnId === null || context.providerTurnState === null
          ? undefined
          : {
              turnId: boundProviderTurnId,
              state: context.providerTurnState,
            });
      const completedTurnWasEmpty =
        isResumeWork &&
        persistedWorkTurn?.state === "completed" &&
        !providerTurnProducedOutput(thread, persistedWorkTurn.turnId);
      if (persistedWorkTurn?.state === "completed" && !completedTurnWasEmpty) {
        return { state: "completed" as const };
      }
      if (persistedWorkTurn?.state === "interrupted") {
        return { state: "cancelled" as const, reason: "recovery turn was interrupted" };
      }
      const resumeSendOptions = isResumeWork
        ? {
            beforeNativeDispatch: syntheticDispatchAdmission(
              obligation,
              // This owner's sourceTurnId is turn-start:<messageId>, not a
              // provider turn id. Pass the message explicitly so admission
              // can find its persisted intent when retrying a started turn.
              admissionSourceMessageId ?? messageId,
            ),
          }
        : undefined;

      const followingSelection = deliveryFollowsThreadSelection(obligation.threadId, messageId);
      const dispatchContext = storageCleanup
        ? {
            ...context.payload,
            modelSelection: thread.modelSelection,
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
          }
        : followingSelection !== undefined
          ? { ...context.payload, modelSelection: thread.modelSelection }
          : context.payload;

      yield* Effect.logDebug("thread-work.active-turn.dispatch", {
        obligationId: obligation.obligationId,
        threadId: obligation.threadId,
        recovery: sourceTurnAlreadyStarted,
      });

      const providerTurn = sourceTurnAlreadyStarted
        ? yield* buildSendTurnRequestForThread({
            threadId: obligation.threadId,
            messageId: recoveryMessageId,
            historyMessageId: messageId,
            // Browser providers type this nudge as a visible user message.
            // The autonomous-continue wall (AGENT_STOP contract) belongs to
            // Agent mode only; a Default-mode thread recovering a crashed
            // turn gets the plain resume sentence (observed live 2026-08-14:
            // a Default chat received the Agent prompt and kept looping).
            messageText: thread.interactionMode === "agent" ? AGENT_CONTINUE_PROMPT : RESUME_PROMPT,
            modelSelection: thread.modelSelection,
            interactionMode: providerInteractionMode(thread.interactionMode),
            createdAt: yield* nowIso,
          }).pipe(Effect.flatMap((request) => sendTurnWithModelPolicy(request, resumeSendOptions)))
        : yield* Effect.acquireUseRelease(
            Effect.sync(() => dispatchingMessages.add(messageId)),
            () =>
              sendProjectedUserTurn({
                thread,
                message: sourceMessage,
                context: dispatchContext,
                switchAnnounced: followingSelection === true,
                ...(resumeSendOptions === undefined ? {} : { sendOptions: resumeSendOptions }),
              }),
            () =>
              Effect.sync(() => {
                dispatchingMessages.delete(messageId);
              }),
          );

      const sessionsAfterSend = yield* providerService.listSessions();
      const liveAfterSend = sessionsAfterSend.find(
        (session) => session.threadId === obligation.threadId,
      );
      // Production adapters hold the session in running while the provider,
      // tools, subagents, or compaction are live. Lightweight test adapters
      // may only acknowledge dispatch; in that case the durable send is done.
      //
      // "connecting" is neither of those: the provider session is still coming
      // up (a real CLI spawn takes ~10s) and has not accepted the turn yet.
      // Retiring the obligation here as "completed" abandons the turn that is
      // about to start — it runs for the rest of its life with no supervisor
      // and no silence watchdog, so a hung upstream request just spins the UI
      // forever. Fall through to the supervised wait, which handles the
      // startup window and every terminal session status on its own.
      if (
        liveAfterSend === undefined ||
        (liveAfterSend.status !== "running" &&
          liveAfterSend.status !== "connecting" &&
          liveAfterSend.status !== "error" &&
          // Claude returns its reusable session to ready even after an API
          // failure. That fast terminal result still needs supervision.
          !(liveAfterSend.status === "ready" && liveAfterSend.lastError !== undefined))
      ) {
        return isResumeWork
          ? yield* retryWorkAfter15Seconds(
              "provider startup resume left no running session to supervise",
            )
          : { state: "completed" as const };
      }
      return yield* waitForProviderTurnTerminal({
        obligation,
        threadId: obligation.threadId,
        turnId: liveAfterSend.activeTurnId ?? providerTurn.turnId,
        attempt: obligation.attempt,
        sentTurnId: providerTurn.turnId,
        requireTurnOutput: isResumeWork,
      });
    }).pipe(
      Effect.catchCause((cause) => {
        const messageId = activeTurnMessageIdFromSourceTurnId(obligation.sourceTurnId);
        if (messageId === null)
          return recoverThreadWorkFailure(obligation.threadId, cause, obligation.attempt);
        return getPersistedTurnStartContext(obligation.threadId, messageId).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.flatMap((context) =>
            context === undefined
              ? recoverThreadWorkFailure(obligation.threadId, cause, obligation.attempt)
              : recoverActiveTurnFailure({
                  context: context.payload,
                  cause,
                  attempt: obligation.attempt,
                }),
          ),
          Effect.catchCause(() =>
            recoverThreadWorkFailure(obligation.threadId, cause, obligation.attempt),
          ),
        );
      }),
    );

  const executeStartupResume: ThreadWorkHandler = (obligation) =>
    Effect.gen(function* () {
      const { commandId, messageId } = startupAutoResumeIds({
        threadId: obligation.threadId,
        incompleteTurnId: obligation.sourceTurnId,
      });
      // The boot obligation used to be a pure supervisor: it waited for a
      // client to arrive and dispatch the resume turn with these ids, and
      // hard-cancelled after the retry cap (~2 minutes) when none did —
      // headless servers and closed laptops never resumed at all. Dispatch
      // the resume turn ourselves, exactly like executeAgentContinuation;
      // the stable command id keeps a racing client dispatch idempotent.
      const [thread, threadShell, sourceTurn] = yield* Effect.all([
        resolveThread(obligation.threadId),
        projectionSnapshotQuery
          .getThreadShellById(obligation.threadId)
          .pipe(Effect.map(Option.getOrUndefined)),
        getPersistedProviderTurnById(obligation.threadId, obligation.sourceTurnId).pipe(
          Effect.map(Option.getOrUndefined),
        ),
      ]);
      if (!thread || !threadShell) {
        return { state: "cancelled" as const, reason: "thread disappeared" };
      }
      if (thread.settledOverride === "settled") {
        return { state: "cancelled" as const, reason: "thread was settled" };
      }
      const syntheticMessage = thread.messages.find((message) => message.id === messageId);
      const context = yield* getPersistedTurnStartContext(obligation.threadId, messageId).pipe(
        Effect.map(Option.getOrUndefined),
      );
      const startupSourceMessageId =
        sourceTurn?.sourceMessageId ?? sourceTurn?.inheritedSourceMessageId ?? null;
      if (syntheticMessage === undefined && context === undefined) {
        if (
          projectionSnapshotQuery.getThreadProviderTurnById !== undefined &&
          sourceTurn === undefined
        ) {
          return yield* retryWorkAfter15Seconds("source turn is not visible yet");
        }
        const sourceContext =
          startupSourceMessageId === null
            ? undefined
            : yield* getPersistedTurnStartContext(
                obligation.threadId,
                startupSourceMessageId,
                obligation.sourceTurnId,
              ).pipe(Effect.map(Option.getOrUndefined));
        if (startupSourceMessageId !== null && sourceContext === undefined) {
          return yield* retryWorkAfter15Seconds("source turn context is not visible yet");
        }
        if (agentLoopSignedOffSinceUserIntent(thread.messages)) {
          return { state: "cancelled" as const, reason: STARTUP_RESUME_SIGNED_OFF_REASON };
        }
        const startupEligibility = {
          sourceTurnId: obligation.sourceTurnId,
          ...(sourceTurn === undefined ? {} : { sourceTurnState: sourceTurn.state }),
          hasLaterRealUserTurn: sourceContext?.hasLaterRealUserTurn === true,
        };
        if (shouldWaitForStartupResume(threadShell, startupEligibility)) {
          return yield* retryWorkAfter15Seconds(
            "provider session is still starting before startup resume",
          );
        }
        if (
          !shouldDispatchStartupResume(threadShell, {
            sourceTurnId: obligation.sourceTurnId,
            ...(sourceTurn === undefined ? {} : { sourceTurnState: sourceTurn.state }),
            hasLaterRealUserTurn: sourceContext?.hasLaterRealUserTurn === true,
          })
        ) {
          return { state: "cancelled" as const, reason: "startup resume was superseded" };
        }
        yield* orchestrationEngine.dispatch({
          type: "thread.turn.start",
          commandId,
          threadId: obligation.threadId,
          message: {
            messageId,
            role: "user",
            text: RESUME_PROMPT,
            attachments: [],
          },
          modelSelection: threadModelSelections.get(obligation.threadId) ?? thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          createdAt: yield* nowIso,
        });
      } else if (
        syntheticMessage !== undefined &&
        (syntheticMessage.role !== "user" || syntheticMessage.text !== RESUME_PROMPT)
      ) {
        return { state: "cancelled" as const, reason: "startup resume identity was reused" };
      }
      const provider = (yield* providerRegistry.getProviders).find(
        (candidate) => candidate.instanceId === obligation.providerInstanceId,
      );
      if (provider?.auth?.status === "unauthenticated") {
        return {
          state: "blocked-authentication" as const,
          reason: "provider authentication required",
        };
      }
      return yield* executeActiveTurnRecovery(
        {
          ...obligation,
          sourceTurnId: activeTurnWorkSourceId(messageId),
        },
        // Fall back to the synthetic resume message we just dispatched. A
        // turn born from a continuation carries no pending_message_id, so
        // `sourceTurn.sourceMessageId` is null for exactly the turns a
        // restart strands. The admission UPDATE then resolves its source id
        // to `COALESCE(NULL, NULL)`, the `EXISTS` over turn-start events can
        // never match, and the obligation is retired as "a later user turn
        // won before native synthetic dispatch" without that guard ever
        // being evaluated. Observed 2026-08-31 on thread 92806586: an
        // in-place app update settled a 16m36s turn, the boot resume
        // dispatched its RESUME_PROMPT at 14:58:05, and 2.6s later killed
        // its own dispatch — the message sat "Queued for Claude" forever.
        // Keying on `messageId` matches the obligation, which is re-keyed to
        // that same synthetic message one line above; a genuinely newer user
        // turn still cancels, because the guard skips only auto-resume ids.
        startupSourceMessageId ?? messageId,
      );
    }).pipe(
      Effect.catchCause((cause) =>
        recoverThreadWorkFailure(obligation.threadId, cause, obligation.attempt),
      ),
    );

  const executeAgentContinuation: ThreadWorkHandler = (obligation) =>
    Effect.gen(function* () {
      if (projectionSnapshotQuery.getThreadTurnStartContext === undefined) {
        return { state: "cancelled" as const, reason: "source turn context unavailable" };
      }
      const { commandId, messageId } = agentAutoResumeIds({
        threadId: obligation.threadId,
        completedTurnId: obligation.sourceTurnId,
      });
      const recoveryMessageId = MessageId.make(
        `agent-continuation-recovery-delivery:${obligation.threadId}:${obligation.sourceTurnId}`,
      );
      const [thread, threadShell, sourceTurn] = yield* Effect.all([
        resolveThread(obligation.threadId),
        projectionSnapshotQuery
          .getThreadShellById(obligation.threadId)
          .pipe(Effect.map(Option.getOrUndefined)),
        getPersistedProviderTurnById(obligation.threadId, obligation.sourceTurnId).pipe(
          Effect.map(Option.getOrUndefined),
        ),
      ]);
      if (!thread || !threadShell || thread.settledOverride === "settled") {
        return {
          state: "cancelled" as const,
          reason: "continuation thread disappeared or settled",
        };
      }
      if (thread.interactionMode !== "agent" || threadShell.interactionMode !== "agent") {
        return {
          state: "cancelled" as const,
          reason: "continuation thread is no longer in Agent mode",
        };
      }
      if (agentLoopSignedOffSinceUserIntent(thread.messages)) {
        return { state: "cancelled" as const, reason: STARTUP_RESUME_SIGNED_OFF_REASON };
      }

      const assistant = thread.messages
        .toReversed()
        .find(
          (message) =>
            message.role === "assistant" &&
            message.turnId === obligation.sourceTurnId &&
            !message.streaming,
        );
      const assistantIndex = assistant
        ? thread.messages.findIndex((message) => message.id === assistant.id)
        : -1;
      const fallbackSourceMessage =
        assistantIndex < 0
          ? undefined
          : thread.messages
              .slice(0, assistantIndex)
              .toReversed()
              .find((message) => message.role === "user");
      const sourceMessageId =
        sourceTurn?.sourceMessageId ??
        sourceTurn?.inheritedSourceMessageId ??
        fallbackSourceMessage?.id;
      const sourceUserMessage = thread.messages.find((message) => message.id === sourceMessageId);
      const turnStartContext = sourceUserMessage
        ? yield* getPersistedTurnStartContext(
            obligation.threadId,
            sourceUserMessage.id,
            obligation.sourceTurnId,
          ).pipe(Effect.map(Option.getOrUndefined))
        : undefined;
      const syntheticMessage = thread.messages.find((message) => message.id === messageId);
      if (!assistant || !sourceUserMessage || !turnStartContext) {
        return yield* retryWorkAfter15Seconds(
          "continuation source message context is not projected yet",
        );
      }
      if (
        turnStartContext?.payload.interactionMode !== "agent" ||
        sourceUserMessage.role !== "user" ||
        isProviderAuthenticationFailure(assistant.text) ||
        !shouldAgentContinueAfterReply(assistant.text) ||
        turnStartContext.hasLaterRealUserTurn
      ) {
        return { state: "cancelled" as const, reason: "continuation was superseded" };
      }

      const isReactiveSourceTurn = sourceTurn?.sourceMessageId === null;
      if (
        isControlOnlyAgentTurn({
          activities: thread.activities,
          sourceTurnId: obligation.sourceTurnId,
          sourceUserMessageText: isReactiveSourceTurn ? undefined : sourceUserMessage?.text,
          sourceUserMessageId: sourceUserMessage.id,
          messages: thread.messages,
        })
      ) {
        return { state: "cancelled" as const, reason: "control-only turn" };
      }

      // Once a newer provider turn has superseded this source turn (for
      // example, a reactive wakeup turn after a background task exited), an
      // un-dispatched continuation can never legally fire. Retire it before
      // checking background tasks so it neither spins on the newer turn's
      // tasks nor blocks the newer turn's own continuation from being claimed.
      if (
        syntheticMessage === undefined &&
        threadShell.latestTurn?.turnId !== obligation.sourceTurnId
      ) {
        return { state: "cancelled" as const, reason: "source turn is no longer continuable" };
      }

      // The turn signed off while work it launched is still running. The
      // agent is waiting on that result on purpose, and the harness re-invokes
      // it when the task exits, so resuming now just wakes it early into the
      // same wait. Defer instead of dispatching; the grace window inside
      // `agentContinuationShouldAwaitBackgroundTask` keeps a provider that
      // never reports the task terminal from parking the thread forever.
      const awaitedTask = agentContinuationShouldAwaitBackgroundTask({
        activities: thread.activities,
        nowEpochMs: yield* DateTime.now.pipe(Effect.map(DateTime.toEpochMillis)),
        processStartedAtEpochMs,
      });
      if (awaitedTask !== null) {
        yield* Effect.logDebug("agent-continuation.awaiting-background-task", {
          threadId: obligation.threadId,
          taskId: awaitedTask.taskId,
        });
        return yield* retryWorkAfter15Seconds(
          `waiting for background task ${awaitedTask.taskId} to finish before resuming`,
        );
      }

      // Two baseline agent-mode brakes (62099dc3b) that were lost when the
      // loop moved server-side: a consecutive-continuation budget and an
      // identical-reply stop. Without them the server loop has strictly
      // fewer runaway defenses than the client loop it replaced.
      const continuationsSinceUser = countContinuationsSinceUserIntent(thread.messages);
      if (continuationsSinceUser >= AGENT_LOOP_MAX_CONSECUTIVE_CONTINUATIONS) {
        return {
          state: "cancelled" as const,
          reason: "agent continuation budget exhausted without user input",
        };
      }
      const previousAssistant = thread.messages
        .slice(0, assistantIndex)
        .toReversed()
        .find((message) => message.role === "assistant" && !message.streaming);
      if (previousAssistant !== undefined && previousAssistant.text === assistant.text) {
        return {
          state: "cancelled" as const,
          reason: "assistant reply identical to the previous turn",
        };
      }

      if (syntheticMessage === undefined) {
        const latestTurn = threadShell.latestTurn;
        if (
          latestTurn?.turnId !== obligation.sourceTurnId ||
          latestTurn.state !== "completed" ||
          latestTurn.assistantMessageId !== assistant.id ||
          threadShell.interactionMode !== "agent" ||
          isAwaitingPersonDecision(threadShell) ||
          !shouldAutoContinueCompletedAgentTurn(threadShell, {
            turnId: obligation.sourceTurnId,
            assistantText: assistant.text,
            turnInteractionMode: turnStartContext.payload.interactionMode,
          })
        ) {
          return { state: "cancelled" as const, reason: "source turn is no longer continuable" };
        }
      } else if (
        syntheticMessage.role !== "user" ||
        syntheticMessage.inputOrigin !== "agent-loop"
      ) {
        return { state: "cancelled" as const, reason: "continuation identity was reused" };
      }

      const provider = (yield* providerRegistry.getProviders).find(
        (candidate) => candidate.instanceId === obligation.providerInstanceId,
      );
      if (provider?.auth?.status === "unauthenticated") {
        return {
          state: "blocked-authentication" as const,
          reason: "provider authentication required",
        };
      }
      if (syntheticMessage === undefined) {
        yield* orchestrationEngine.dispatch({
          type: "thread.turn.start",
          commandId,
          threadId: obligation.threadId,
          message: {
            messageId,
            role: "user",
            text: AGENT_CONTINUE_PROMPT,
            inputOrigin: "agent-loop",
            attachments: [],
          },
          modelSelection: threadModelSelections.get(obligation.threadId) ?? thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          createdAt: yield* nowIso,
        });
      }

      const [refreshed, refreshedShell] = yield* Effect.all([
        resolveThread(obligation.threadId),
        projectionSnapshotQuery
          .getThreadShellById(obligation.threadId)
          .pipe(Effect.map(Option.getOrUndefined)),
      ]);
      if (!refreshed || !refreshedShell) {
        return { state: "cancelled" as const, reason: "thread disappeared" };
      }
      if (refreshed.interactionMode !== "agent" || refreshedShell.interactionMode !== "agent") {
        return {
          state: "cancelled" as const,
          reason: "continuation thread is no longer in Agent mode",
        };
      }
      const deliveryAlreadyRecorded = messageDeliveryRecorded(refreshed, messageId);
      const [syntheticTurnContext, recoveryTurn] = yield* Effect.all([
        getPersistedTurnStartContext(obligation.threadId, messageId).pipe(
          Effect.map(Option.getOrUndefined),
        ),
        getPersistedProviderTurnForMessage(obligation.threadId, recoveryMessageId).pipe(
          Effect.map(Option.getOrUndefined),
        ),
      ]);
      if (!syntheticTurnContext) {
        return yield* retryWorkAfter15Seconds("projected continuation context is not visible yet");
      }
      if (syntheticTurnContext.hasLaterRealUserTurn) {
        return { state: "cancelled" as const, reason: "user message won the continuation race" };
      }

      const persistedWorkTurn =
        recoveryTurn ??
        (syntheticTurnContext.providerTurnId === null ||
        syntheticTurnContext.providerTurnState === null
          ? undefined
          : {
              turnId: syntheticTurnContext.providerTurnId,
              state: syntheticTurnContext.providerTurnState,
            });
      if (
        persistedWorkTurn?.state === "completed" &&
        providerTurnProducedOutput(refreshed, persistedWorkTurn.turnId)
      ) {
        return { state: "completed" as const };
      }
      if (persistedWorkTurn?.state === "interrupted") {
        return { state: "cancelled" as const, reason: "continuation turn was interrupted" };
      }

      const sessions = yield* providerService.listSessions();
      const active = sessions.find((session) => session.threadId === obligation.threadId);
      if (active?.status === "running" && active.activeTurnId !== undefined) {
        return yield* waitForProviderTurnTerminal({
          obligation,
          threadId: obligation.threadId,
          turnId: active.activeTurnId,
          attempt: obligation.attempt,
          requireTurnOutput: true,
        });
      }

      const deliveryMessageId =
        persistedWorkTurn === undefined && !deliveryAlreadyRecorded ? messageId : recoveryMessageId;
      const selectedDeliveryAlreadyRecorded = messageDeliveryRecorded(refreshed, deliveryMessageId);
      let dispatchedTurnId: TurnId | undefined;
      let admittedRoute: ProviderServiceNativeDispatchRoute | undefined;
      if (!selectedDeliveryAlreadyRecorded || deliveryMessageId === recoveryMessageId) {
        const [deliveryThread, deliveryShell] = yield* Effect.all([
          resolveThread(obligation.threadId),
          projectionSnapshotQuery
            .getThreadShellById(obligation.threadId)
            .pipe(Effect.map(Option.getOrUndefined)),
        ]);
        if (
          !deliveryThread ||
          !deliveryShell ||
          deliveryThread.interactionMode !== "agent" ||
          deliveryShell.interactionMode !== "agent"
        ) {
          return {
            state: "cancelled" as const,
            reason: "continuation thread is no longer in Agent mode",
          };
        }
        const request = yield* buildSendTurnRequestForThread({
          threadId: obligation.threadId,
          messageId: deliveryMessageId,
          messageText: AGENT_CONTINUE_PROMPT,
          modelSelection:
            threadModelSelections.get(obligation.threadId) ?? deliveryThread.modelSelection,
          interactionMode: providerInteractionMode(deliveryThread.interactionMode),
          createdAt: yield* nowIso,
        });
        const [dispatchThread, dispatchShell] = yield* Effect.all([
          resolveThread(obligation.threadId),
          projectionSnapshotQuery
            .getThreadShellById(obligation.threadId)
            .pipe(Effect.map(Option.getOrUndefined)),
        ]);
        if (
          !dispatchThread ||
          !dispatchShell ||
          dispatchThread.interactionMode !== "agent" ||
          dispatchShell.interactionMode !== "agent"
        ) {
          return {
            state: "cancelled" as const,
            reason: "continuation thread is no longer in Agent mode",
          };
        }
        dispatchedTurnId = (yield* sendTurnWithModelPolicy(request, {
          beforeNativeDispatch: syntheticDispatchAdmission(obligation, sourceUserMessage.id),
          onNativeDispatchRoute: (route) => {
            admittedRoute = route;
          },
        })).turnId;
      }
      if (!selectedDeliveryAlreadyRecorded) {
        yield* waitForMessageDelivery({
          threadId: obligation.threadId,
          messageId: deliveryMessageId,
          // ProviderService invokes the route callback synchronously after
          // its final binding check. Missing metadata is an invariant breach;
          // fail closed on acceptance proof rather than risk supervising or
          // retrying a receipt-capable delivery before it is durable.
          required: admittedRoute?.messageDeliveryReceipts ?? true,
        });
      }
      const sessionsAfterDelivery = yield* providerService.listSessions();
      const liveAfterDelivery = sessionsAfterDelivery.find(
        (session) => session.threadId === obligation.threadId,
      );
      // A delivery receipt means the provider pulled the message; it does not
      // mean the provider turn, tool, subagent, or compaction work finished.
      if (liveAfterDelivery?.status !== "running") {
        return yield* retryWorkAfter15Seconds("provider continuation is not running");
      }
      const activeTurnId = liveAfterDelivery.activeTurnId ?? dispatchedTurnId;
      if (activeTurnId === undefined) {
        return yield* retryWorkAfter15Seconds("running provider session has no active turn id");
      }
      return yield* waitForProviderTurnTerminal({
        obligation,
        threadId: obligation.threadId,
        turnId: activeTurnId,
        attempt: obligation.attempt,
        requireTurnOutput: true,
        sentTurnId: dispatchedTurnId,
      });
    }).pipe(
      Effect.catchCause((cause) =>
        recoverThreadWorkFailure(obligation.threadId, cause, obligation.attempt),
      ),
    );

  const executeAuthenticationResume: ThreadWorkHandler = (obligation) =>
    Effect.gen(function* () {
      const deliveryMessageId = MessageId.make(
        `provider-auth-resume-delivery:${obligation.threadId}:${obligation.sourceTurnId}`,
      );
      const [thread, threadShell, deliveryTurn, sourceTurn] = yield* Effect.all([
        resolveThread(obligation.threadId),
        projectionSnapshotQuery
          .getThreadShellById(obligation.threadId)
          .pipe(Effect.map(Option.getOrUndefined)),
        getPersistedProviderTurnForMessage(obligation.threadId, deliveryMessageId).pipe(
          Effect.map(Option.getOrUndefined),
        ),
        getPersistedProviderTurnById(obligation.threadId, obligation.sourceTurnId).pipe(
          Effect.map(Option.getOrUndefined),
        ),
      ]);
      if (!thread || !threadShell || thread.settledOverride === "settled") {
        return { state: "cancelled" as const, reason: "authentication pause was superseded" };
      }
      const assistant = thread.messages
        .toReversed()
        .find(
          (message) =>
            message.role === "assistant" &&
            message.turnId === obligation.sourceTurnId &&
            !message.streaming,
        );
      const assistantIndex = assistant
        ? thread.messages.findIndex((message) => message.id === assistant.id)
        : -1;
      const fallbackSourceMessage =
        assistantIndex < 0
          ? undefined
          : thread.messages
              .slice(0, assistantIndex)
              .toReversed()
              .find((message) => message.role === "user");
      const sourceMessageId =
        sourceTurn?.sourceMessageId ??
        sourceTurn?.inheritedSourceMessageId ??
        fallbackSourceMessage?.id;
      const sourceMessage = thread.messages.find((message) => message.id === sourceMessageId);
      const sourceContext = sourceMessage
        ? yield* getPersistedTurnStartContext(
            obligation.threadId,
            sourceMessage.id,
            obligation.sourceTurnId,
          ).pipe(Effect.map(Option.getOrUndefined))
        : undefined;
      if (!assistant || !sourceMessage || !sourceContext) {
        return yield* retryWorkAfter15Seconds(
          "authentication source message context is not projected yet",
        );
      }
      if (
        sourceMessage.role !== "user" ||
        !isProviderAuthenticationFailure(assistant.text) ||
        (deliveryTurn === undefined && sourceContext.hasLaterRealUserTurn)
      ) {
        return { state: "cancelled" as const, reason: "authentication pause is stale" };
      }

      if (deliveryTurn === undefined) {
        const latestTurn = threadShell.latestTurn;
        if (
          threadShell.archivedAt !== null ||
          latestTurn?.turnId !== obligation.sourceTurnId ||
          (latestTurn.state !== "completed" &&
            latestTurn.state !== "incomplete" &&
            latestTurn.state !== "error") ||
          latestTurn.assistantMessageId !== assistant.id ||
          isAwaitingPersonDecision(threadShell)
        ) {
          return { state: "cancelled" as const, reason: "authentication pause was superseded" };
        }
      } else if (
        deliveryTurn.state === "completed" &&
        providerTurnProducedOutput(thread, deliveryTurn.turnId)
      ) {
        return { state: "completed" as const };
      } else if (deliveryTurn.state === "interrupted") {
        return { state: "cancelled" as const, reason: "authentication resume was interrupted" };
      }

      if (thread.interactionMode !== "agent" || threadShell.interactionMode !== "agent") {
        if (deliveryTurn?.state === "running") {
          return yield* waitForProviderTurnTerminal({
            obligation,
            threadId: obligation.threadId,
            turnId: deliveryTurn.turnId,
            attempt: obligation.attempt,
            requireTurnOutput: true,
          });
        }
        return {
          state: "cancelled" as const,
          reason: "authentication resume requires Agent mode",
        };
      }

      const provider = (yield* providerRegistry.getProviders).find(
        (candidate) => candidate.instanceId === obligation.providerInstanceId,
      );
      if (provider?.status !== "ready" || provider.auth?.status !== "authenticated") {
        return {
          state: "blocked-authentication" as const,
          reason: "provider authentication required",
        };
      }
      const [refreshed, refreshedShell] = yield* Effect.all([
        resolveThread(obligation.threadId),
        projectionSnapshotQuery
          .getThreadShellById(obligation.threadId)
          .pipe(Effect.map(Option.getOrUndefined)),
      ]);
      if (
        !refreshed ||
        !refreshedShell ||
        refreshed.settledOverride === "settled" ||
        refreshed.interactionMode !== "agent" ||
        refreshedShell.interactionMode !== "agent"
      ) {
        return { state: "cancelled" as const, reason: "authentication pause was superseded" };
      }
      const deliveryAlreadyRecorded = messageDeliveryRecorded(refreshed, deliveryMessageId);
      const sessions = yield* providerService.listSessions();
      const active = sessions.find((session) => session.threadId === obligation.threadId);
      const activeDeliveryTurnId = active?.status === "running" ? active.activeTurnId : undefined;
      // Before the recovery turn exists, newer user intent, an archive, or
      // a human gate wins. Once that exact turn is running, keep its durable
      // supervisor alive instead of abandoning it.
      const disposition = classifyAuthenticationResumeDispatch({
        ...(active === undefined ? {} : { sessionStatus: active.status }),
        ...(activeDeliveryTurnId === undefined ? {} : { activeTurnId: activeDeliveryTurnId }),
        ...(deliveryTurn === undefined ? {} : { deliveryTurnId: deliveryTurn.turnId }),
        preDispatchSuperseded:
          refreshedShell.archivedAt !== null ||
          sourceContext.hasLaterRealUserTurn ||
          isAwaitingPersonDecision(refreshedShell) ||
          (deliveryTurn === undefined &&
            refreshedShell.latestTurn?.turnId !== obligation.sourceTurnId),
      });
      if (disposition === "supervise" && activeDeliveryTurnId !== undefined) {
        return yield* waitForProviderTurnTerminal({
          obligation,
          threadId: obligation.threadId,
          turnId: activeDeliveryTurnId,
          attempt: obligation.attempt,
          requireTurnOutput: true,
        });
      }
      if (disposition === "retry" || disposition === "supervise") {
        return yield* retryWorkAfter15Seconds(
          "running authentication recovery has no active turn id",
        );
      }
      if (disposition === "cancel") {
        return { state: "cancelled" as const, reason: "authentication pause was superseded" };
      }
      let dispatchedTurnId: TurnId | undefined;
      let admittedRoute: ProviderServiceNativeDispatchRoute | undefined;
      if (!deliveryAlreadyRecorded || deliveryTurn !== undefined) {
        const createdAt = yield* nowIso;
        const request = yield* buildSendTurnRequestForThread({
          threadId: obligation.threadId,
          messageId: deliveryMessageId,
          messageText: AGENT_CONTINUE_PROMPT,
          modelSelection: refreshed.modelSelection,
          interactionMode: providerInteractionMode(refreshed.interactionMode),
          createdAt,
        });
        dispatchedTurnId = (yield* sendTurnWithModelPolicy(request, {
          beforeNativeDispatch: Effect.gen(function* () {
            const [dispatchThread, dispatchShell] = yield* Effect.all([
              resolveThread(obligation.threadId),
              projectionSnapshotQuery
                .getThreadShellById(obligation.threadId)
                .pipe(Effect.map(Option.getOrUndefined)),
            ]).pipe(
              Effect.mapError(
                (error) =>
                  new ProviderAdapterRequestError({
                    provider: "t3",
                    method: SYNTHETIC_DISPATCH_SUPERSEDED_METHOD,
                    detail:
                      "Could not revalidate Agent mode before authentication resume dispatch.",
                    failureKind: "retryable-upstream",
                    cause: error,
                  }),
              ),
            );
            if (
              !dispatchThread ||
              !dispatchShell ||
              dispatchThread.interactionMode !== "agent" ||
              dispatchShell.interactionMode !== "agent"
            ) {
              return yield* new ProviderAdapterRequestError({
                provider: "t3",
                method: SYNTHETIC_DISPATCH_SUPERSEDED_METHOD,
                detail: "Authentication resume left Agent mode before native dispatch.",
              });
            }
            yield* syntheticDispatchAdmission(obligation, sourceMessage.id);
          }),
          onNativeDispatchRoute: (route) => {
            admittedRoute = route;
          },
        })).turnId;
      }
      if (!deliveryAlreadyRecorded) {
        yield* waitForMessageDelivery({
          threadId: obligation.threadId,
          messageId: deliveryMessageId,
          required: admittedRoute?.messageDeliveryReceipts ?? true,
        });
      }
      const sessionsAfterDelivery = yield* providerService.listSessions();
      const liveAfterDelivery = sessionsAfterDelivery.find(
        (session) => session.threadId === obligation.threadId,
      );
      if (liveAfterDelivery?.status !== "running") {
        return yield* retryWorkAfter15Seconds("provider authentication resume is not running");
      }
      const activeTurnId = liveAfterDelivery.activeTurnId ?? dispatchedTurnId;
      if (activeTurnId === undefined) {
        return yield* retryWorkAfter15Seconds("running provider session has no active turn id");
      }
      return yield* waitForProviderTurnTerminal({
        obligation,
        threadId: obligation.threadId,
        turnId: activeTurnId,
        attempt: obligation.attempt,
        requireTurnOutput: true,
        sentTurnId: dispatchedTurnId,
      });
    }).pipe(
      Effect.catchCause((cause) =>
        recoverThreadWorkFailure(obligation.threadId, cause, obligation.attempt),
      ),
    );

  /**
   * Stops leftover Claude `Monitor` watches when a non-housekeeping turn
   * signs off with `AGENT_STOP`, so an open-ended log watch cannot hold a
   * finished chat in Working until timeout or manual cancellation.
   *
   * Scoped strictly to Claude `local_monitor` tasks: Antigravity schedules
   * support standing daemons that intentionally outlive `AGENT_STOP`, and
   * browser-tab-cleanup / project-check turns emit `AGENT_STOP` only to end
   * their own housekeeping check without cancelling an in-flight watch.
   */

  return {
    pauseThreadForProviderAuthenticationFailure,
    messageDeliveryRecorded,
    PROVIDER_SILENCE_RESTART_MS,
    PROVIDER_MID_TURN_SILENCE_RESTART_MS,
    retryWorkAfter15Seconds,
    MAX_FAILURE_RETRY_ATTEMPTS,
    historyRecoveriesByThread,
    discardHistoryIfUnusable,
    retryFailureWork,
    retryTransientUpstreamWork,
    syntheticDispatchAdmission,
    recoverThreadWorkFailure,
    getPersistedProviderTurnForMessage,
    getPersistedProviderTurnById,
    liveProviderRunsTurn,
    waitForProviderTurnTerminal,
    DEFERRED_RETRY_MAX_ATTEMPTS,
    appendProviderSilenceRestartNotice,
    recordActiveTurnFailure,
    recoverActiveTurnFailure,
    executeActiveTurnRecovery,
    executeStartupResume,
    executeAgentContinuation,
    executeAuthenticationResume,
  };
}

export type RecoveryWorkHandlers = ReturnType<typeof makeRecoveryWorkHandlers>;
