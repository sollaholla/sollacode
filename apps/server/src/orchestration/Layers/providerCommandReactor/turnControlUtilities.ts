import {
  type MessageId,
  type ModelSelection,
  type OrchestrationSession,
  type OrchestrationThread,
  type ProviderInstanceId,
  type ProviderSession,
  type ThreadId,
  type TurnId,
} from "@t3tools/contracts";
import { SETTINGS_UPDATE_MESSAGE_PREFIX } from "@t3tools/shared/settingsPrompt";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  activeTurnWorkSourceId,
  agentContinuationShouldAwaitBackgroundTask,
} from "../../agentModeContinuation.ts";
import type { ProviderCommandReactorContext } from "./reactorContext.ts";

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

export function makeTurnControlUtilities(ctx: ProviderCommandReactorContext) {
  const {
    processStartedAtEpochMs,
    orchestrationEngine,
    projectionSnapshotQuery,
    providerService,
    threadWorkObligations,
    serverCommandId,
    serverEventId,
    setThreadSession,
    stopProviderSession,
  } = ctx;

  const releaseInterruptedTurnOwnership = Effect.fn("releaseInterruptedTurnOwnership")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly interruptedTurnId: TurnId;
      readonly replacementMessageId: MessageId;
      readonly session: OrchestrationSession | null | undefined;
      readonly reason: string;
    }) {
      const releasedAt = yield* nowIso;
      const session = input.session;
      if (input.reason === "provider.live-steering-unsupported") {
        yield* orchestrationEngine.dispatch({
          type: "thread.activity.append",
          commandId: yield* serverCommandId("provider-follow-up"),
          threadId: input.threadId,
          activity: {
            id: yield* serverEventId(),
            tone: "info",
            kind: "turn.follow-up",
            summary: "Continuing with your follow-up",
            payload: { messageId: input.replacementMessageId },
            turnId: input.interruptedTurnId,
            createdAt: releasedAt,
          },
          createdAt: releasedAt,
        });
      }
      if (!session || (session.status === "stopped" && session.activeTurnId === null)) return;
      const expectedSession = {
        updatedAt: session.updatedAt,
        activeTurnId: session.activeTurnId,
      };
      yield* threadWorkObligations
        .cancelByThread({
          threadId: input.threadId,
          updatedAt: releasedAt,
          blockedReason: input.reason,
          mode: "turn-interrupt",
          exceptSourceTurnId: activeTurnWorkSourceId(input.replacementMessageId),
          expectedSession,
        })
        .pipe(
          Effect.tap((cancelled) =>
            Effect.logInfo("provider.turn-replacement.released-owners", {
              threadId: input.threadId,
              interruptedTurnId: input.interruptedTurnId,
              cancelled,
            }),
          ),
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
            return Effect.logWarning("provider.turn-replacement.release-failed", {
              threadId: input.threadId,
              cause: Cause.pretty(cause),
            });
          }),
        );
      yield* setThreadSession({
        threadId: input.threadId,
        session: {
          ...session,
          // This is an intentional replacement, not an unexpected provider exit.
          status: "interrupted",
          activeTurnId: null,
          lastError: null,
          updatedAt: releasedAt,
        },
        createdAt: releasedAt,
        expectedSession,
      }).pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
          return Effect.logWarning("provider.turn-replacement.session-terminalize-failed", {
            threadId: input.threadId,
            cause: Cause.pretty(cause),
          });
        }),
      );
    },
  );

  // A burst ends when the queue advances or goes stale without advancing.
  // FIFO may deliver an older message whose button was never pressed, so the
  // receipt need not name a burst member. Expiring a stalled burst lets a
  // retry after the client's send-now timeout escalate to stopping the
  // session instead of staying locked out forever behind a wedged turn.
  const FORCE_SEND_BURST_STALE_MS = 20_000;
  const forceSendBursts = new Map<
    string,
    {
      readonly afterSequence: number;
      readonly startedAtMs: number;
      readonly interruptedTurnId: TurnId | undefined;
      readonly messageIds: Set<string>;
      acceptedTurnId?: TurnId;
    }
  >();

  function isQueueAcceptance(activity: OrchestrationThread["activities"][number]): boolean {
    return activity.kind === "message.delivered" || activity.kind === "provider.queue.promoted";
  }

  function canJoinForceSendTurn(thread: OrchestrationThread, messageId: MessageId): boolean {
    const burst = forceSendBursts.get(String(thread.id));
    const session = thread.session;
    return (
      burst !== undefined &&
      burst.messageIds.has(String(messageId)) &&
      session?.status === "running" &&
      session.activeTurnId !== null &&
      session.activeTurnId !== burst.interruptedTurnId &&
      (burst.acceptedTurnId === session.activeTurnId ||
        thread.activities.some(
          (activity) => activity.turnId === session.activeTurnId && isQueueAcceptance(activity),
        ))
    );
  }

  const dispatchingMessages = new Set<MessageId>();
  const waitingForBackgroundWorkReason = "waiting for background work before sending";

  const backgroundTaskInFlight = Effect.fn("backgroundTaskInFlight")(function* (
    thread: OrchestrationThread,
  ) {
    return agentContinuationShouldAwaitBackgroundTask({
      activities: thread.activities,
      nowEpochMs: yield* DateTime.now.pipe(Effect.map(DateTime.toEpochMillis)),
      processStartedAtEpochMs,
    });
  });

  const userSendInterruption = Effect.fn("userSendInterruption")(function* (
    thread: OrchestrationThread,
    liveSession: ProviderSession | undefined,
    activeTurnId: TurnId | undefined,
    selection: ModelSelection | undefined,
    text: string,
  ) {
    const currentProviderInstanceId =
      liveSession?.providerInstanceId ??
      thread.session?.providerInstanceId ??
      thread.modelSelection.instanceId;
    // A composer repeats the chat's stored preference even when a provider
    // override owns this turn. A follow-up must still join the running session.
    const liveChoice = ctx.providerSessionModelSelections.get(thread.id);
    const repeatsAssignment =
      activeTurnId !== undefined &&
      selection !== undefined &&
      liveChoice?.selection.instanceId === currentProviderInstanceId &&
      ctx.modelSelectionsEqual(selection, liveChoice.assigned) &&
      !ctx.modelSelectionsEqual(selection, liveChoice.selection);
    const switchesProvider =
      !repeatsAssignment &&
      selection !== undefined &&
      selection.instanceId !== currentProviderInstanceId;
    const switchesModel =
      !repeatsAssignment &&
      selection !== undefined &&
      selection.model !== (liveSession?.model ?? thread.modelSelection.model);
    const capabilities =
      !switchesProvider && (activeTurnId !== undefined || switchesModel)
        ? yield* providerService
            .getCapabilities(currentProviderInstanceId)
            .pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
    const replacesSession =
      switchesProvider ||
      (switchesModel && capabilities?.sessionModelSwitch === "unsupported") ||
      text.startsWith(SETTINGS_UPDATE_MESSAGE_PREFIX);
    return {
      currentProviderInstanceId,
      replacesSession,
      providerCannotLiveSteer:
        activeTurnId !== undefined &&
        !replacesSession &&
        capabilities?.liveSteering === "unsupported",
    };
  });

  const replaceProviderTurn = Effect.fn("replaceProviderTurn")(function* (
    thread: OrchestrationThread,
    liveProviderSession: ProviderSession | undefined,
    currentProviderInstanceId: ProviderInstanceId,
    interruptedTurnId: TurnId,
    messageId: MessageId,
  ) {
    // Cooperative interrupt is not enough on Claude: `query.interrupt()`
    // can acknowledge while the SDK loop keeps the turn alive, so the
    // parked replacement never starts until the user hits Stop (which also
    // closes the session). Close the session the same way Stop does.
    yield* providerService
      .interruptTurn({
        threadId: thread.id,
        turnId: interruptedTurnId,
      })
      .pipe(
        Effect.timeout("2 seconds"),
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
          return Effect.logWarning("provider.turn-replacement.interrupt-failed", {
            threadId: thread.id,
            turnId: interruptedTurnId,
            cause: Cause.pretty(cause),
          });
        }),
      );
    yield* (
      liveProviderSession === undefined
        ? Effect.void
        : stopProviderSession({
            threadId: thread.id,
            expectedSession: {
              providerInstanceId: currentProviderInstanceId,
              createdAt: liveProviderSession.createdAt,
            },
          })
    ).pipe(
      Effect.timeout("10 seconds"),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
        return Effect.logWarning("provider.turn-replacement.stop-failed", {
          threadId: thread.id,
          cause: Cause.pretty(cause),
        });
      }),
    );
    // Stopping the provider is not enough to let the parked replacement
    // run. The scheduler admits one active obligation per thread, and the
    // dying turn's own supervisor (its startup-resume / continuation /
    // delivery row) keeps that slot until something durable ends it — and
    // `stopSession` leaves no projected session change behind for every
    // adapter (mcpBridge emits none). Observed 2026-09-02 on threads
    // 66e462cc and 92806586: a Claude switch sat "Queued" for four minutes
    // until the user pressed Stop, whose interrupt projection ran exactly
    // this bookkeeping and released the handoff within 70ms. Do the same
    // here: release the interrupted turn's owners (queued user deliveries
    // are spared, and a claimed one is handed back to pending), then
    // terminalize the session row so the interrupted turn settles instead
    // of showing "Working" against a provider that is gone.
    yield* releaseInterruptedTurnOwnership({
      threadId: thread.id,
      interruptedTurnId,
      replacementMessageId: messageId,
      session: thread.session,
      reason: "thread.turn-replacement-requested",
    });
  });

  const projectStorageCleanupEligibility = Effect.fn("projectStorageCleanupEligibility")(function* (
    threadId: ThreadId,
  ) {
    const shell = yield* projectionSnapshotQuery.getThreadShellById(threadId);
    if (Option.isNone(shell)) return "ineligible" as const;
    const now = yield* nowIso;
    const chat = shell.value;
    if (chat.archivedAt !== null || chat.settledOverride === "settled") {
      return "ineligible" as const;
    }
    let current = chat;
    const visited = new Set<ThreadId>([chat.id]);
    while (current.isSideChat === true) {
      const parentId = current.sideChatParentThreadId;
      if (parentId == null || visited.has(parentId)) return "ineligible" as const;
      const parentOption = yield* projectionSnapshotQuery.getThreadShellById(parentId);
      if (Option.isNone(parentOption)) return "ineligible" as const;
      const parent = parentOption.value;
      if (parent.archivedAt !== null || parent.settledOverride === "settled") {
        return "ineligible" as const;
      }
      if (parent.snoozedUntil && parent.snoozedUntil > now) {
        return "deferred" as const;
      }
      visited.add(parentId);
      current = parent;
    }
    if (
      chat.hasPendingUserInput ||
      chat.hasPendingApprovals ||
      chat.hasActionableProposedPlan ||
      (chat.snoozedUntil && chat.snoozedUntil > now)
    ) {
      return "deferred" as const;
    }
    return "ready" as const;
  });

  const projectStorageCleanupCanRun = Effect.fn("projectStorageCleanupCanRun")(function* (
    threadId: ThreadId,
  ) {
    return (yield* projectStorageCleanupEligibility(threadId)) === "ready";
  });

  return {
    releaseInterruptedTurnOwnership,
    FORCE_SEND_BURST_STALE_MS,
    forceSendBursts,
    isQueueAcceptance,
    canJoinForceSendTurn,
    dispatchingMessages,
    waitingForBackgroundWorkReason,
    backgroundTaskInFlight,
    userSendInterruption,
    replaceProviderTurn,
    projectStorageCleanupEligibility,
    projectStorageCleanupCanRun,
  };
}

export type TurnControlUtilities = ReturnType<typeof makeTurnControlUtilities>;
