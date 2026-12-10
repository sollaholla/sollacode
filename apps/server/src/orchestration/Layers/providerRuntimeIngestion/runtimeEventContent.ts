import {
  type AssistantDeliveryMode,
  MessageId,
  type OrchestrationThreadShell,
  type ProviderRuntimeEvent,
} from "@t3tools/contracts";
import {
  consumeAgentStopStreamDelta,
  INITIAL_AGENT_STOP_STREAM_STATE,
} from "@t3tools/shared/agentMode";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { getProviderOrchestrationCapabilities } from "../../../provider/providerCapabilities.ts";
import { isSyntheticAgentLoopUserMessage } from "../../agentModeContinuation.ts";
import { type ProjectionThreadIngestionContext } from "../../Services/ProjectionSnapshotQuery.ts";
import type { AssistantAndPlanBuffering } from "./assistantAndPlanBuffering.ts";
import {
  assistantSegmentBaseKeyFromEvent,
  findMessageById,
  hasAssistantMessageForTurn,
  hasRenderableAssistantText,
  proposedPlanIdForTurn,
  proposedPlanIdFromEvent,
  providerAssistantStreamKey,
  providerTurnKey,
  toTurnId,
} from "./eventMapping.ts";
import type { ProviderRuntimeIngestionContext } from "./ingestionContext.ts";
import type { RuntimeEventLifecycleState } from "./runtimeEventLifecycle.ts";

type ThreadIngestionContextError = Effect.Error<
  ReturnType<ProviderRuntimeIngestionContext["resolveThreadIngestionContext"]>
>;

export function makeRuntimeEventContentProcessor(
  ctx: ProviderRuntimeIngestionContext,
  buffering: AssistantAndPlanBuffering,
) {
  const {
    orchestrationEngine,
    providerService,
    serverSettingsService,
    providerCommandId,
    agentStopStreamStateByTurnKey,
    emittedAgentStopByTurnKey,
  } = ctx;

  const {
    bufferedAssistantTextByMessageId,
    bufferedProposedPlanById,
    rememberAssistantMessageId,
    forgetAssistantMessageId,
    getAssistantMessageIdsForTurn,
    clearAssistantMessageIdsForTurn,
    setAssistantSegmentStateForTurn,
    clearAssistantSegmentStateForTurn,
    getActiveAssistantMessageIdForTurn,
    getOrCreateAssistantMessageId,
    appendBufferedAssistantText,
    clearBufferedAssistantText,
    appendBufferedProposedPlan,
    flushBufferedAssistantMessagesForTurn,
    finalizeAssistantMessage,
    finalizeActiveAssistantSegmentForTurn,
    finalizeBufferedProposedPlan,
    clearTurnStateForSession,
  } = buffering;

  const processContentEvent = (input: {
    readonly event: ProviderRuntimeEvent;
    readonly thread: OrchestrationThreadShell;
    readonly lifecycle: RuntimeEventLifecycleState;
    readonly getLoadedThreadContext: () => Effect.Effect<
      ProjectionThreadIngestionContext | null,
      ThreadIngestionContextError
    >;
  }) =>
    Effect.gen(function* () {
      const { event, thread, lifecycle, getLoadedThreadContext } = input;
      const { now, eventMatchesSession, shouldApplyThreadLifecycle } = lifecycle;

      const assistantDelta =
        event.type === "content.delta" && event.payload.streamKind === "assistant_text"
          ? event.payload.delta
          : undefined;
      const proposedPlanDelta =
        event.type === "turn.proposed.delta" ? event.payload.delta : undefined;

      let projectedAssistantDelta = assistantDelta;
      let streamedAgentStop = false;
      const assistantTurnId = toTurnId(event.turnId) ?? thread.session?.activeTurnId ?? undefined;
      if (projectedAssistantDelta !== undefined && assistantTurnId !== undefined) {
        // Assistant items within one provider turn are separate stream
        // segments (for example, a progress update followed by the final
        // answer). Never carry a partial control-token candidate from one
        // assistant item into the next. Custom agents in Default mode also
        // emit AGENT_STOP; honoring it only in Agent mode left those threads
        // looking crashed and auto-resuming.
        const streamKey = providerAssistantStreamKey(thread.id, assistantTurnId, event.itemId);
        const streamState = yield* Cache.get(agentStopStreamStateByTurnKey, streamKey);
        const consumed = consumeAgentStopStreamDelta(streamState, projectedAssistantDelta);
        yield* Cache.set(agentStopStreamStateByTurnKey, streamKey, consumed.state);
        projectedAssistantDelta = consumed.delta;
        streamedAgentStop = consumed.emittedStop;
      }

      if (projectedAssistantDelta && projectedAssistantDelta.length > 0) {
        const turnId = toTurnId(event.turnId);
        // Grok often opens a turn with a newline-only chunk. Starting an
        // assistant item from that draws an empty card. Do not invent a
        // Working/tool activity for those blanks — the existing Working row
        // already covers an in-progress turn.
        if (projectedAssistantDelta.trim().length === 0) {
          const activeMessageId =
            turnId === undefined
              ? Option.none()
              : yield* getActiveAssistantMessageIdForTurn(thread.id, turnId);
          if (Option.isNone(activeMessageId)) {
            projectedAssistantDelta = undefined;
          }
        }
      }
      if (projectedAssistantDelta && projectedAssistantDelta.length > 0) {
        const turnId = toTurnId(event.turnId);
        const assistantMessageId = yield* getOrCreateAssistantMessageId({
          threadId: thread.id,
          event,
          ...(turnId ? { turnId } : {}),
        });
        if (turnId) {
          yield* rememberAssistantMessageId(thread.id, turnId, assistantMessageId);
        }

        const assistantDeliveryMode: AssistantDeliveryMode = yield* Effect.map(
          serverSettingsService.getSettings,
          (settings) => (settings.enableAssistantStreaming ? "streaming" : "buffered"),
        );
        if (assistantDeliveryMode === "buffered") {
          const spillChunk = yield* appendBufferedAssistantText(
            assistantMessageId,
            projectedAssistantDelta,
          );
          if (spillChunk.length > 0) {
            yield* orchestrationEngine.dispatch({
              type: "thread.message.assistant.delta",
              commandId: yield* providerCommandId(event, "assistant-delta-buffer-spill"),
              threadId: thread.id,
              messageId: assistantMessageId,
              delta: spillChunk,
              ...(turnId ? { turnId } : {}),
              createdAt: now,
            });
          }
        } else {
          yield* orchestrationEngine.dispatch({
            type: "thread.message.assistant.delta",
            commandId: yield* providerCommandId(event, "assistant-delta"),
            threadId: thread.id,
            messageId: assistantMessageId,
            delta: projectedAssistantDelta,
            ...(turnId ? { turnId } : {}),
            createdAt: now,
          });
        }
      }

      if (streamedAgentStop && assistantTurnId !== undefined) {
        // If the user sent a new message while this final response was still
        // streaming (steered into the finishing turn), do NOT interrupt the
        // turn on AGENT_STOP or the user's request gets swallowed.
        const threadContext = yield* getLoadedThreadContext();
        const activeAssistantMessageId = Option.getOrUndefined(
          yield* getActiveAssistantMessageIdForTurn(thread.id, assistantTurnId),
        );
        const assistantIdx =
          threadContext !== null && activeAssistantMessageId !== undefined
            ? threadContext.messages.findIndex((msg) => msg.id === activeAssistantMessageId)
            : -1;
        const hasNewerUserMessage =
          threadContext !== null &&
          assistantIdx !== -1 &&
          threadContext.messages.slice(assistantIdx + 1).some(
            (msg) =>
              msg.role === "user" &&
              !isSyntheticAgentLoopUserMessage({
                role: msg.role,
                id: msg.id,
                text: msg.text,
                inputOrigin: msg.inputOrigin,
              }),
          );
        if (!hasNewerUserMessage) {
          yield* Cache.set(
            emittedAgentStopByTurnKey,
            providerTurnKey(thread.id, assistantTurnId),
            true,
          );
          yield* providerService
            .interruptTurn({
              threadId: thread.id,
              turnId: assistantTurnId,
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("agent-stop.stream-interrupt-failed", {
                  threadId: thread.id,
                  turnId: assistantTurnId,
                  cause: Cause.pretty(cause),
                }),
              ),
            );
        }
      }

      const pauseForUserTurnId =
        event.type === "request.opened" || event.type === "user-input.requested"
          ? toTurnId(event.turnId)
          : undefined;
      if (pauseForUserTurnId) {
        const threadContext = yield* getLoadedThreadContext();
        const assistantDeliveryMode: AssistantDeliveryMode = yield* Effect.map(
          serverSettingsService.getSettings,
          (settings) => (settings.enableAssistantStreaming ? "streaming" : "buffered"),
        );
        const flushedMessageIds =
          assistantDeliveryMode === "buffered"
            ? yield* flushBufferedAssistantMessagesForTurn({
                event,
                threadId: thread.id,
                turnId: pauseForUserTurnId,
                createdAt: now,
                commandTag:
                  event.type === "request.opened"
                    ? "assistant-delta-flush-on-request-opened"
                    : "assistant-delta-flush-on-user-input-requested",
              })
            : new Set<MessageId>();
        yield* finalizeActiveAssistantSegmentForTurn({
          event,
          threadId: thread.id,
          turnId: pauseForUserTurnId,
          createdAt: now,
          commandTag:
            event.type === "request.opened"
              ? "assistant-complete-on-request-opened"
              : "assistant-complete-on-user-input-requested",
          finalDeltaCommandTag:
            event.type === "request.opened"
              ? "assistant-delta-finalize-on-request-opened"
              : "assistant-delta-finalize-on-user-input-requested",
          hasProjectedMessage:
            threadContext !== null &&
            hasAssistantMessageForTurn(threadContext.messages, pauseForUserTurnId, {
              streamingOnly: true,
            }),
          flushedMessageIds,
        });
      }

      if (proposedPlanDelta && proposedPlanDelta.length > 0) {
        const planId = proposedPlanIdFromEvent(event, thread.id);
        yield* appendBufferedProposedPlan(planId, proposedPlanDelta, now);
      }

      const museAssistantSnapshot =
        getProviderOrchestrationCapabilities(event.provider)
          .replacesStreamedAssistantWithSnapshots &&
        (event.type === "item.updated" || event.type === "item.completed") &&
        event.payload.itemType === "assistant_message" &&
        event.itemId !== undefined &&
        typeof event.payload.detail === "string";

      if (museAssistantSnapshot && eventMatchesSession) {
        // Muse's durable view replays complete item snapshots, not the
        // ephemeral deltas that produced them. A snapshot must replace a
        // persisted partial item, including when streaming was buffered.
        const messageId = MessageId.make(`assistant:${event.itemId}`);
        const turnId = toTurnId(event.turnId);
        const threadContext = yield* getLoadedThreadContext();
        const existing = findMessageById(threadContext?.messages ?? [], messageId);
        const consumed = consumeAgentStopStreamDelta(
          INITIAL_AGENT_STOP_STREAM_STATE,
          event.payload.detail,
        );
        const completed = event.type === "item.completed";
        const buffered = yield* Cache.getOption(bufferedAssistantTextByMessageId, messageId);
        const deliveredText = (existing?.text ?? "") + Option.getOrElse(buffered, () => "");
        const oldPrefix =
          !completed &&
          deliveredText.length > consumed.delta.length &&
          deliveredText.startsWith(consumed.delta);
        // Replayed open snapshots cannot reopen completed items or truncate
        // a longer prefix already delivered before a disconnect.
        if (!(existing && !existing.streaming && !completed) && !oldPrefix) {
          yield* clearBufferedAssistantText(messageId);
          if (hasRenderableAssistantText(consumed.delta) || existing) {
            yield* orchestrationEngine.dispatch({
              type: "thread.message.assistant.delta",
              commandId: yield* providerCommandId(event, "muse-assistant-snapshot"),
              threadId: thread.id,
              messageId,
              delta: consumed.delta,
              textMode: "replace",
              ...(turnId ? { turnId } : {}),
              createdAt: now,
            });
          }
          if (turnId) {
            yield* Cache.set(
              agentStopStreamStateByTurnKey,
              providerAssistantStreamKey(thread.id, turnId, event.itemId),
              consumed.state,
            );
            if (consumed.emittedStop) {
              yield* Cache.set(emittedAgentStopByTurnKey, providerTurnKey(thread.id, turnId), true);
            }
            if (!completed) {
              yield* rememberAssistantMessageId(thread.id, turnId, messageId);
              yield* setAssistantSegmentStateForTurn(thread.id, turnId, {
                baseKey: assistantSegmentBaseKeyFromEvent(event),
                nextSegmentIndex: 1,
                activeMessageId: messageId,
              });
            }
          }
        }
        if (completed && (existing || hasRenderableAssistantText(consumed.delta))) {
          yield* clearBufferedAssistantText(messageId);
          yield* orchestrationEngine.dispatch({
            type: "thread.message.assistant.complete",
            commandId: yield* providerCommandId(event, "muse-assistant-snapshot-complete"),
            ...(event.historicalReplay ? { historicalReplay: true as const } : {}),
            threadId: thread.id,
            messageId,
            ...(turnId ? { turnId } : {}),
            createdAt: now,
          });
          if (turnId) {
            yield* forgetAssistantMessageId(thread.id, turnId, messageId);
            const active = yield* getActiveAssistantMessageIdForTurn(thread.id, turnId);
            if (Option.isSome(active) && active.value === messageId) {
              yield* clearAssistantSegmentStateForTurn(thread.id, turnId);
            }
          }
        }
      }

      const assistantCompletion =
        !museAssistantSnapshot &&
        event.type === "item.completed" &&
        event.payload.itemType === "assistant_message"
          ? {
              messageId: MessageId.make(
                `assistant:${event.itemId ?? event.turnId ?? event.eventId}`,
              ),
              fallbackText: event.payload.detail,
            }
          : undefined;
      const proposedPlanCompletion =
        event.type === "turn.proposed.completed"
          ? {
              planId: proposedPlanIdFromEvent(event, thread.id),
              turnId: toTurnId(event.turnId),
              planMarkdown: event.payload.planMarkdown,
            }
          : undefined;

      if (assistantCompletion) {
        const threadContext = yield* getLoadedThreadContext();
        const messages = threadContext?.messages ?? [];
        const turnId = toTurnId(event.turnId);
        const activeAssistantMessageId = turnId
          ? yield* getActiveAssistantMessageIdForTurn(thread.id, turnId)
          : Option.none<MessageId>();
        const hasAssistantMessagesForTurn =
          turnId !== undefined ? hasAssistantMessageForTurn(messages, turnId) : false;
        const assistantMessageId = Option.getOrElse(
          activeAssistantMessageId,
          () => assistantCompletion.messageId,
        );
        const existingAssistantMessage = findMessageById(messages, assistantMessageId);
        const shouldApplyFallbackCompletionText =
          !existingAssistantMessage || existingAssistantMessage.text.length === 0;

        const shouldSkipRedundantCompletion =
          Option.isNone(activeAssistantMessageId) &&
          turnId !== undefined &&
          hasAssistantMessagesForTurn &&
          (assistantCompletion.fallbackText?.trim().length ?? 0) === 0;

        if (!shouldSkipRedundantCompletion) {
          if (turnId && Option.isNone(activeAssistantMessageId)) {
            yield* rememberAssistantMessageId(thread.id, turnId, assistantMessageId);
          }

          yield* finalizeAssistantMessage({
            event,
            threadId: thread.id,
            messageId: assistantMessageId,
            ...(turnId ? { turnId } : {}),
            createdAt: now,
            commandTag: "assistant-complete",
            finalDeltaCommandTag: "assistant-delta-finalize",
            hasProjectedMessage: existingAssistantMessage !== undefined,
            ...(assistantCompletion.fallbackText !== undefined && shouldApplyFallbackCompletionText
              ? { fallbackText: assistantCompletion.fallbackText }
              : {}),
          });

          if (turnId) {
            yield* forgetAssistantMessageId(thread.id, turnId, assistantMessageId);
          }
        }

        if (turnId) {
          yield* clearAssistantSegmentStateForTurn(thread.id, turnId);
        }
      }

      if (proposedPlanCompletion) {
        const threadContext = yield* getLoadedThreadContext();
        yield* finalizeBufferedProposedPlan({
          event,
          threadId: thread.id,
          threadProposedPlans: threadContext?.proposedPlans ?? [],
          planId: proposedPlanCompletion.planId,
          ...(proposedPlanCompletion.turnId ? { turnId: proposedPlanCompletion.turnId } : {}),
          fallbackMarkdown: proposedPlanCompletion.planMarkdown,
          updatedAt: now,
        });
      }

      if (event.type === "turn.completed") {
        const threadContext = yield* getLoadedThreadContext();
        const messages = threadContext?.messages ?? [];
        const proposedPlans = threadContext?.proposedPlans ?? [];
        const turnId = toTurnId(event.turnId);
        if (turnId) {
          const assistantMessageIds = yield* getAssistantMessageIdsForTurn(thread.id, turnId);
          yield* Effect.forEach(
            assistantMessageIds,
            (assistantMessageId) =>
              finalizeAssistantMessage({
                event,
                threadId: thread.id,
                messageId: assistantMessageId,
                turnId,
                createdAt: now,
                commandTag: "assistant-complete-finalize",
                finalDeltaCommandTag: "assistant-delta-finalize-fallback",
                hasProjectedMessage: findMessageById(messages, assistantMessageId) !== undefined,
              }),
            { concurrency: 1 },
          ).pipe(Effect.asVoid);
          yield* clearAssistantMessageIdsForTurn(thread.id, turnId);
          yield* clearAssistantSegmentStateForTurn(thread.id, turnId);

          // Flush every plan this turn streamed but never completed - one per
          // plan id, so a turn's second plan is not folded into its first.
          const turnPlanId = proposedPlanIdForTurn(thread.id, turnId);
          const bufferedTurnPlanIds = Array.from(
            yield* Cache.keys(bufferedProposedPlanById),
          ).filter((planId) => planId === turnPlanId || planId.startsWith(`${turnPlanId}:`));
          yield* Effect.forEach(
            bufferedTurnPlanIds,
            (planId) =>
              finalizeBufferedProposedPlan({
                event,
                threadId: thread.id,
                threadProposedPlans: proposedPlans,
                planId,
                turnId,
                updatedAt: now,
              }),
            { concurrency: 1 },
          ).pipe(Effect.asVoid);
        }
      }

      if (event.type === "session.exited" && shouldApplyThreadLifecycle) {
        yield* clearTurnStateForSession(thread.id);
      }
    });

  return { processContentEvent };
}
