import { MessageId, type TurnId } from "@t3tools/contracts";
import {
  AGENT_CONTINUE_PROMPT,
  isProviderAuthenticationFailure,
  shouldAgentContinueAfterReply,
} from "@t3tools/shared/agentMode";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ProviderAdapterRequestError } from "../../../provider/Errors.ts";
import { type ProviderServiceNativeDispatchRoute } from "../../../provider/Services/ProviderService.ts";
import { type ThreadWorkHandler } from "../../Services/ThreadWorkScheduler.ts";
import {
  agentAutoResumeIds,
  agentContinuationShouldAwaitBackgroundTask,
  isAwaitingPersonDecision,
  isControlOnlyAgentTurn,
  agentLoopSignedOffSinceUserIntent,
  shouldAutoContinueCompletedAgentTurn,
  STARTUP_RESUME_SIGNED_OFF_REASON,
} from "../../agentModeContinuation.ts";
import {
  SYNTHETIC_DISPATCH_SUPERSEDED_METHOD,
  AGENT_LOOP_MAX_CONSECUTIVE_CONTINUATIONS,
  classifyAuthenticationResumeDispatch,
  countContinuationsSinceUserIntent,
  providerTurnProducedOutput,
  providerInteractionMode,
} from "../ProviderCommandReactor.logic.ts";
import type { ProviderCommandReactorContext } from "./reactorContext.ts";
import type { RecoverySupervision } from "./recoverySupervision.ts";

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

export function makeContinuationAndAuthResume(
  ctx: ProviderCommandReactorContext,
  supervision: RecoverySupervision,
) {
  const {
    processStartedAtEpochMs,
    orchestrationEngine,
    projectionSnapshotQuery,
    providerService,
    providerRegistry,
    threadModelSelections,
    resolveThread,
    sendTurnWithModelPolicy,
    buildSendTurnRequestForThread,
    waitForMessageDelivery,
    getPersistedTurnStartContext,
  } = ctx;
  const {
    messageDeliveryRecorded,
    retryWorkAfter15Seconds,
    syntheticDispatchAdmission,
    recoverThreadWorkFailure,
    getPersistedProviderTurnForMessage,
    getPersistedProviderTurnById,
    waitForProviderTurnTerminal,
  } = supervision;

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

  return {
    executeAgentContinuation,
    executeAuthenticationResume,
  };
}

export type ContinuationAndAuthResume = ReturnType<typeof makeContinuationAndAuthResume>;
