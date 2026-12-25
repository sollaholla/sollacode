import { isVibeDeployThreadId, IsoDateTime } from "@t3tools/contracts";
import { VIBE_PAUSE_COMMAND_PREFIX } from "../../../persistence/Services/VibeStore.ts";
import * as Effect from "effect/Effect";

import type { ProviderIntentEvent } from "../ProviderCommandReactor.logic.ts";
import type { ProviderCommandReactorContext } from "./reactorContext.ts";
import type { TurnControlUtilities } from "./turnControlUtilities.ts";

export function makeTurnInterruptAndTaskStopHandlers(
  ctx: ProviderCommandReactorContext,
  utilities: TurnControlUtilities,
) {
  const {
    providerService,
    vibeStore,
    appendProviderFailureActivity,
    formatFailureDetail,
    setThreadSession,
    resolveThread,
    appendTaskStoppedActivity,
    backgroundTaskProcesses,
    stopProviderSession,
  } = ctx;

  const { forceSendBursts } = utilities;

  /**
   * Kill one background task or sub-agent, leaving the turn running.
   *
   * Deliberately never touches the session: the whole point of a per-task
   * stop is that the rest of the turn survives. The panel folds its rows
   * from `task.*` activities and only leaves `running` on a `task.completed`,
   * so a successful stop synthesises one — providers that emit their own
   * terminal notification simply re-fold the same row, and providers that do
   * not would otherwise leave the killed task claiming to run forever.
   */
  const processTaskStopRequested = Effect.fn("processTaskStopRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.task-stop-requested" }>,
  ) {
    const { threadId, taskId, createdAt } = event.payload;
    const thread = yield* resolveThread(threadId);
    if (!thread) return;
    const session = thread.session;

    // No session owns a task that outlived a restart, and ending a process by
    // its number alone is not safe. Say so instead of claiming it stopped.
    const survivor = yield* (
      backgroundTaskProcesses?.survivor({ threadId, taskId }) ?? Effect.succeed(undefined)
    );
    if (survivor !== undefined) {
      yield* appendProviderFailureActivity({
        threadId,
        kind: "provider.task.stop.failed",
        summary: "Could not stop the task",
        detail: `It was started before Solla Code restarted and is still running as process ${survivor}. End that process on the computer it runs on, or ask the agent to.`,
        turnId: session?.activeTurnId ?? null,
        createdAt,
      });
      return;
    }

    if (!session || session.status === "stopped") {
      // Nothing is left to kill, but the row still claims to run — settle it
      // rather than reporting a failure the user cannot act on.
      yield* appendTaskStoppedActivity({ threadId, taskId, createdAt });
      return;
    }

    // Only a provider that can kill a task by id ever announces one: the
    // rows come from Claude and Grok, and both declare `taskStop`. So a stop
    // aimed at a session that cannot stop tasks is a stop aimed at a row this
    // session never started — the thread was switched to another provider
    // after the task began, and that switch tore the owning runtime down with
    // the task inside it. Reporting "could not stop the task" here left the
    // row advertising live background work with no control able to clear it,
    // which is what a Muse thread looked like on 2026-09-12. Settle it, and
    // say which of the two stops this was.
    // Same resolution the steer path uses: a session row that never recorded
    // its instance still belongs to whichever instance the thread is bound
    // to, and giving up on the undefined would send the stop to a provider
    // nobody asked about.
    const sessionInstanceId = session.providerInstanceId ?? thread.modelSelection.instanceId;
    const providerCannotStopTasks =
      sessionInstanceId === undefined
        ? false
        : yield* providerService.getCapabilities(sessionInstanceId).pipe(
            Effect.map((capabilities) => capabilities.taskStop === false),
            // An unreadable capability -- like an unnamed instance -- is not
            // grounds for declaring the task dead; ask the provider and let
            // the RPC answer.
            Effect.orElseSucceed(() => false),
          );
    if (providerCannotStopTasks) {
      yield* appendTaskStoppedActivity({
        threadId,
        taskId,
        createdAt,
        detail: "The runtime that started it is no longer running",
      });
      return;
    }

    yield* providerService.stopTask({ threadId, taskId }).pipe(
      // A provider task RPC is advisory and must not monopolize the ordinary
      // event worker forever. The task remains visible with a failure if the
      // provider does not acknowledge it in time.
      Effect.timeout("5 seconds"),
      Effect.flatMap(() => appendTaskStoppedActivity({ threadId, taskId, createdAt })),
      Effect.catchCause((cause) =>
        appendProviderFailureActivity({
          threadId,
          kind: "provider.task.stop.failed",
          summary: "Could not stop the task",
          detail: formatFailureDetail(cause),
          turnId: thread.session?.activeTurnId ?? null,
          createdAt,
        }),
      ),
    );
  });

  const processTurnInterruptRequested = Effect.fn("processTurnInterruptRequested")(function* (
    event: Extract<ProviderIntentEvent, { type: "thread.turn-interrupt-requested" }>,
  ) {
    forceSendBursts.delete(String(event.payload.threadId));
    const threadId = event.payload.threadId;
    if (isVibeDeployThreadId(threadId)) {
      // Persist explicit cancellation BEFORE tearing down the provider turn/session
      // so startup recovery never misclassifies a cancelled deploy as recoverable.
      yield* vibeStore
        .recordDeployStopIntent({
          threadId,
          intent: "cancelled",
          recordedAt: IsoDateTime.make(event.payload.createdAt),
        })
        .pipe(Effect.ignoreCause({ log: true }));
    }
    const commandId = event.commandId?.startsWith(VIBE_PAUSE_COMMAND_PREFIX)
      ? event.commandId
      : null;
    const reportStop = (stopped: boolean) =>
      commandId === null
        ? Effect.void
        : vibeStore
            .recordInterruptOutcome({ threadId, commandId, stopped })
            .pipe(Effect.ignoreCause({ log: true }));
    const thread = yield* resolveThread(threadId);
    if (!thread && commandId === null) return;
    // Explicit Stop parks undelivered queued messages rather than hiding or
    // resending them. Send now can release that parked work deliberately;
    // provider handoff uses turn-interrupt mode and returns it to pending, and so
    // does an interrupt with `keepQueuedMessages`.
    const session = thread?.session;
    const liveSessions = yield* providerService
      .listSessions(commandId === null ? undefined : { includeStale: true })
      .pipe(Effect.result);
    if (commandId !== null && liveSessions._tag === "Failure") {
      yield* reportStop(false);
      return;
    }
    const liveSession = (liveSessions._tag === "Success" ? liveSessions.success : []).find(
      (candidate) => candidate.threadId === threadId && candidate.status !== "closed",
    );
    const previouslyFailed =
      commandId !== null &&
      (yield* vibeStore
        .interruptPreviouslyFailed(commandId)
        .pipe(Effect.orElseSucceed(() => true)));
    let verifiedStopped = !liveSession && !previouslyFailed;
    if (!session && !liveSession) {
      yield* reportStop(verifiedStopped);
      return;
    }
    const interruptedAt = event.payload.createdAt;
    const alreadyIdle =
      !liveSession && session?.status === "stopped" && session.activeTurnId === null;

    /**
     * Stop is authoritative over T3's own state, and only best-effort over the
     * provider's. Those two must never be conflated.
     *
     * The session row is what the composer reads to decide it is "working", so
     * leaving it on `running` because a dead CLI could not be reached is the
     * one outcome the user cannot recover from: the spinner keeps turning, the
     * Stop button re-arms against a turn nobody can kill, and the silence
     * watchdog keeps re-dispatching the turn behind it. Observed 2026-08-06,
     * when a usage-limited Codex session pinned a thread in `running` for
     * three hours across five watchdog restarts.
     *
     * So the row is cleared unconditionally at the end of this handler. A
     * provider that refuses to die still gets its failure surfaced as an
     * activity, but it no longer holds the thread hostage.
     */
    if (!liveSession && (session?.status === "stopped" || commandId !== null)) {
      // Nothing to kill upstream, but the row may still claim an active turn.
      // Fall through to the terminalization below rather than reporting a
      // failure the user cannot act on.
      yield* Effect.logDebug("provider turn interrupt on an already-stopped session", {
        threadId: event.payload.threadId,
        activeTurnId: session?.activeTurnId,
      });
    } else {
      // Orchestration turn ids are not provider turn ids, so interrupt by session.
      // A provider interrupt is cooperative and can acknowledge before its CLI or
      // an in-flight tool actually exits. Explicit Stop is stronger: try the
      // cooperative path briefly, then close the provider session so no orphaned
      // process can continue emitting work. The next message restores the
      // provider from its persisted resume cursor.
      let cooperativeInterruptFailure: string | null = null;
      yield* providerService.interruptTurn({ threadId: event.payload.threadId }).pipe(
        Effect.timeout("2 seconds"),
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            cooperativeInterruptFailure = formatFailureDetail(cause);
          }),
        ),
      );
      // A wedged adapter can hang here as easily as it hung mid-turn — an
      // unbounded stop would strand the whole interrupt and never reach the
      // terminalization below, which is precisely the state Stop exists to
      // escape. Bound it, and treat the timeout as a provider failure.
      const stopFailure = yield* stopProviderSession({ threadId: event.payload.threadId }).pipe(
        Effect.timeout("10 seconds"),
        Effect.as(null),
        Effect.catchCause((cause) => Effect.succeed(formatFailureDetail(cause))),
      );
      if (commandId !== null && stopFailure === null) {
        verifiedStopped = yield* providerService.listSessions({ includeStale: true }).pipe(
          Effect.map(
            (sessions) =>
              !sessions.some((entry) => entry.threadId === threadId && entry.status !== "closed"),
          ),
          Effect.timeout("5 seconds"),
          Effect.orElseSucceed(() => false),
        );
      }
      if (stopFailure !== null) {
        verifiedStopped = false;
        yield* appendProviderFailureActivity({
          threadId: event.payload.threadId,
          kind: "provider.turn.interrupt.failed",
          summary: "Stopped locally; the provider session may still be running",
          detail: [
            cooperativeInterruptFailure
              ? `The provider did not acknowledge the cooperative interrupt: ${cooperativeInterruptFailure}`
              : null,
            `The provider session could not be stopped: ${stopFailure}`,
            "This thread was released anyway, so it is safe to send again. A stale provider process, if any, is reaped separately.",
          ]
            .filter((entry): entry is string => entry !== null)
            .join("\n"),
          turnId:
            event.payload.turnId ?? liveSession?.activeTurnId ?? session?.activeTurnId ?? null,
          createdAt: interruptedAt,
        });
      } else if (cooperativeInterruptFailure) {
        yield* Effect.logWarning("provider cooperative interrupt required a forced session stop", {
          threadId: event.payload.threadId,
          detail: cooperativeInterruptFailure,
        });
      }
    }

    if (!alreadyIdle && session)
      yield* setThreadSession({
        threadId: event.payload.threadId,
        session: {
          ...session,
          status: "stopped",
          activeTurnId: null,
          lastError: null,
          updatedAt: interruptedAt,
        },
        createdAt: interruptedAt,
      });
    yield* reportStop(verifiedStopped);
  });

  return {
    processTaskStopRequested,
    processTurnInterruptRequested,
  };
}
