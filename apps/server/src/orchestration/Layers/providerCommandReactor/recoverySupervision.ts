import {
  MessageId,
  type OrchestrationThread,
  type OrchestrationThreadShell,
  ThreadId,
  type TurnId,
} from "@t3tools/contracts";
import {
  isProviderAuthenticationFailure,
  isTerminalProviderRefusal,
} from "@t3tools/shared/agentMode";
import { parseVibeChatInactiveDetail } from "@t3tools/shared/vibe";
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
import { type ThreadWorkObligation } from "../../../persistence/Services/ThreadWorkObligations.ts";
import { type ThreadWorkExecutionOutcome } from "../../Services/ThreadWorkScheduler.ts";
import { activeTurnMessageIdFromSourceTurnId } from "../../agentModeContinuation.ts";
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
  isRetryableUpstreamFailure,
  isLocalProviderControlPlaneTimeout,
  isLocalProviderResumeTimeout,
  isProviderContextRecoveryRequired,
  isSyntheticDispatchSuperseded,
  providerTurnProducedOutput,
} from "../ProviderCommandReactor.logic.ts";
import type {
  ProviderCommandReactorContext,
  ProviderCommandReactorLiveOptions,
} from "./reactorContext.ts";

/** Fastest a turn wait re-reads its thread, so a streaming reply costs few reads. */
const TURN_WAIT_MIN_INTERVAL = Duration.millis(250);
/**
 * Slowest it re-reads one. The thread's events wake the wait; this covers a
 * change that reached the projection without one, and the silence watchdog.
 */
const TURN_WAIT_MAX_INTERVAL = Duration.seconds(1);

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

/**
 * Vibe ownership refusals only change when the board does, so retrying them
 * every 15 seconds just repeats the same failure.
 */
export const isNonRetryableVibeOwnershipFailure = (reason: string) =>
  reason.includes("Cannot verify Vibe process ownership") ||
  reason.includes("Cannot verify Vibe job recovery") ||
  parseVibeChatInactiveDetail(reason) !== null;

export function makeRecoverySupervision(
  ctx: ProviderCommandReactorContext,
  options?: ProviderCommandReactorLiveOptions,
) {
  const {
    orchestrationEngine,
    projectionSnapshotQuery,
    providerService,
    providerRegistry,
    threadWorkObligations,
    threadWorkScheduler,
    serverCommandId,
    serverEventId,
    formatFailureDetail,
    setThreadSession,
    setThreadSessionErrorOnTurnStartFailure,
    resolveThread,
    withNextThreadEvent,
    stopProviderSession,
  } = ctx;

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
    isTerminalProviderRefusal(reason) || isNonRetryableVibeOwnershipFailure(reason)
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
    _input: { readonly threadId: ThreadId },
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
    if (isTerminalProviderRefusal(detail) || isNonRetryableVibeOwnershipFailure(detail)) {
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

  /** Until the thread's next event, within the turn wait's bounds. */
  const waitForThreadChange = (threadId: ThreadId) =>
    withNextThreadEvent(threadId, (nextEvent) =>
      Effect.sleep(TURN_WAIT_MIN_INTERVAL).pipe(
        Effect.andThen(nextEvent),
        Effect.timeoutOption(TURN_WAIT_MAX_INTERVAL),
        Effect.asVoid,
      ),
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
      // awaited row only on that uncommon mismatch path; the normal check
      // remains a single lightweight shell query.
      const awaitedTurn =
        latestTurn?.turnId === input.turnId
          ? latestTurn
          : yield* getPersistedProviderTurnById(input.threadId, input.turnId).pipe(
              Effect.map(Option.getOrUndefined),
            );
      if (awaitedTurn !== undefined) {
        if (awaitedTurn.state === "completed") {
          if (input.requireTurnOutput === true) {
            // Runs once, when the turn settles — not on every check.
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
        yield* waitForThreadChange(input.threadId);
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
        // state waiting here forever while the claim heartbeat renewed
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

      yield* waitForThreadChange(input.threadId);
    }
  });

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
    appendProviderSilenceRestartNotice,
  };
}

export type RecoverySupervision = ReturnType<typeof makeRecoverySupervision>;
