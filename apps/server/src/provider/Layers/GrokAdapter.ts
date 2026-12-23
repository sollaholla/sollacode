import { type GrokSettings, TurnId } from "@t3tools/contracts";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import type * as EffectAcpSchema from "effect-acp/schema";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { ProviderAdapterRequestError, ProviderAdapterValidationError } from "../Errors.ts";
import { grokCollaborationPromptBlock } from "../GrokCollaboration.ts";
import { type GrokAdapterShape } from "../Services/GrokAdapter.ts";
import {
  addBoundedSetEntry,
  mapAcpToAdapterError,
  setBoundedMapEntry,
} from "../acp/AcpAdapterSupport.ts";
import { applyAcpRequestedSessionMode } from "../acp/AcpSessionModes.ts";
import { applyGrokAcpModelSelection, resolveGrokAcpBaseModelId } from "../acp/GrokAcpSupport.ts";
import { GROK_TASK_KILL_METHODS, grokTaskKillPayload } from "../acp/GrokBackgroundTasks.ts";
import { makeProposedPlanBlockTracker } from "../proposedPlanBlocks.ts";
import { makeGrokQueuePromotion } from "./grokAdapter/queuePromotion.ts";
import {
  appendPromptResultToTurn,
  completedStopReasonFromPromptResponse,
  type GrokAdapterLiveOptions,
  makeGrokAdapterRuntime,
  preserveAcceptedGrokTurn,
  PROVIDER,
  settlePendingApprovalsAsCancelled,
  settlePendingUserInputsAsCancelled,
} from "./grokAdapter/sessionRuntime.ts";
import { makeGrokSessionStartup } from "./grokAdapter/sessionStartup.ts";

export {
  type GrokAdapterLiveOptions,
  grokPromptSettlementBelongsToContext,
  preserveAcceptedGrokTurn,
} from "./grokAdapter/sessionRuntime.ts";

export function makeGrokAdapter(grokSettings: GrokSettings, options?: GrokAdapterLiveOptions) {
  return Effect.gen(function* () {
    const runtime = yield* makeGrokAdapterRuntime(grokSettings, options);
    const {
      boundInstanceId,
      fileSystem,
      serverConfig,
      managedNativeEventLogger,
      sessions,
      runtimeEventPubSub,
      nowIso,
      randomUUIDv4,
      makeEventStamp,
      offerRuntimeEvent,
      emitGrokAccountUsage,
      emitGrokTokenUsage,
      withThreadLock,
      signalQueueOrLifecycleChange,
      settlePromptInFlight,
      requireSession,
      stopSessionInternal,
    } = runtime;

    const { startSession } = makeGrokSessionStartup(runtime);
    const { promoteQueuedTurn } = makeGrokQueuePromotion(runtime);

    const sendTurn: GrokAdapterShape["sendTurn"] = (input, options) =>
      Effect.gen(function* () {
        const prepared = yield* withThreadLock(
          input.threadId,
          Effect.gen(function* () {
            const ctx = yield* requireSession(input.threadId);
            const liveSteerTarget = input.liveSteerTarget;
            if (
              liveSteerTarget !== undefined &&
              (liveSteerTarget.providerInstanceId !== boundInstanceId ||
                sessions.get(input.threadId) !== ctx ||
                ctx.stopped ||
                ctx.session.status !== "running" ||
                ctx.activeTurnId !== liveSteerTarget.activeTurnId ||
                ctx.session.activeTurnId !== liveSteerTarget.activeTurnId)
            ) {
              return yield* new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "turn/steer",
                detail: `Live steer target '${liveSteerTarget.activeTurnId}' is no longer the active Grok turn for thread '${input.threadId}'.`,
              });
            }
            // A sendTurn while a prompt is in flight is a steer: the agent
            // folds the new prompt into the ongoing work, so the active turn
            // id is reused instead of opening a new turn.
            const steeringTurnId =
              liveSteerTarget?.activeTurnId ??
              (ctx.promptsInFlight > 0 ? ctx.activeTurnId : undefined);
            const turnId = steeringTurnId ?? TurnId.make(yield* randomUUIDv4);
            // Count this prompt immediately so a superseded in-flight prompt
            // resolving from here on does not settle the turn; decremented on
            // preparation failure here, and after the prompt below otherwise.
            ctx.promptsInFlight += 1;
            // Bind the turn id before cooperative yields so interruptTurn can
            // settle this prompt even if stop arrives during preparation.
            ctx.activeTurnId = turnId;
            ctx.session = {
              ...ctx.session,
              status: steeringTurnId === undefined ? "connecting" : "running",
              activeTurnId: turnId,
              updatedAt: yield* nowIso,
            };

            return yield* Effect.gen(function* () {
              const turnModelSelection =
                input.modelSelection?.instanceId === boundInstanceId
                  ? input.modelSelection
                  : undefined;
              const requestedTurnModelId = turnModelSelection?.model
                ? resolveGrokAcpBaseModelId(turnModelSelection.model)
                : undefined;
              const appliedSelection = yield* applyGrokAcpModelSelection({
                runtime: ctx.acp,
                currentModelId: ctx.currentModelId,
                requestedModelId: requestedTurnModelId,
                currentEffort: ctx.currentEffort,
                requestedEffort: getModelSelectionStringOptionValue(turnModelSelection, "effort"),
                sessionSetupResult: ctx.sessionSetupResult,
                mapError: (cause) =>
                  mapAcpToAdapterError(PROVIDER, input.threadId, "session/set_model", cause),
              });
              const currentModelId = appliedSelection.modelId;
              ctx.currentEffort = appliedSelection.reasoningEffort;
              yield* applyAcpRequestedSessionMode({
                runtime: ctx.acp,
                runtimeMode: ctx.session.runtimeMode,
                interactionMode: input.interactionMode,
                mapError: (cause) =>
                  mapAcpToAdapterError(PROVIDER, input.threadId, "session/set_mode", cause),
              });
              if (input.interactionMode !== undefined) {
                ctx.interactionMode = input.interactionMode;
              }

              const text = input.input?.trim();
              const imagePromptParts = yield* Effect.forEach(
                input.attachments ?? [],
                (attachment) =>
                  Effect.gen(function* () {
                    const attachmentPath = resolveAttachmentPath({
                      attachmentsDir: serverConfig.attachmentsDir,
                      attachment,
                    });
                    if (!attachmentPath) {
                      return yield* new ProviderAdapterRequestError({
                        provider: PROVIDER,
                        method: "session/prompt",
                        detail: `Invalid attachment id '${attachment.id}'.`,
                      });
                    }
                    const bytes = yield* fileSystem.readFile(attachmentPath).pipe(
                      Effect.mapError(
                        (cause) =>
                          new ProviderAdapterRequestError({
                            provider: PROVIDER,
                            method: "session/prompt",
                            detail: cause.message,
                            cause,
                          }),
                      ),
                    );
                    return {
                      type: "image",
                      data: Buffer.from(bytes).toString("base64"),
                      mimeType: attachment.mimeType,
                    } satisfies EffectAcpSchema.ContentBlock;
                  }),
              );
              const collaborationBlock = grokCollaborationPromptBlock(input.interactionMode);
              const collaborationText =
                collaborationBlock?.type === "text" ? collaborationBlock.text : undefined;
              const previousCollaborationInstructions = ctx.lastDeliveredCollaborationInstructions;
              const shouldSendCollaborationBlock =
                collaborationText !== undefined &&
                collaborationText !== previousCollaborationInstructions;
              const sentCollaborationInstructions = shouldSendCollaborationBlock
                ? collaborationText
                : undefined;
              const promptParts: Array<EffectAcpSchema.ContentBlock> = [
                ...(shouldSendCollaborationBlock && collaborationBlock ? [collaborationBlock] : []),
                ...(text ? [{ type: "text" as const, text }] : []),
                ...imagePromptParts,
              ];

              if (promptParts.length === 0) {
                return yield* new ProviderAdapterValidationError({
                  provider: PROVIDER,
                  operation: "sendTurn",
                  issue: "Turn requires non-empty text or attachments.",
                });
              }

              ctx.currentModelId = currentModelId;
              const displayModel = currentModelId
                ? resolveGrokAcpBaseModelId(currentModelId)
                : undefined;
              if (ctx.interruptedTurnIds.has(turnId)) {
                yield* settlePromptInFlight(input.threadId, turnId, ctx.acpSessionId, {
                  completedStopReason: "cancelled",
                  emitTurnCompletion: false,
                  settleAllPrompts: true,
                });
                return yield* new ProviderAdapterRequestError({
                  provider: PROVIDER,
                  method: "session/prompt",
                  detail: "Grok prompt was interrupted during preparation.",
                });
              }
              if (steeringTurnId === undefined) {
                ctx.lastPlanFingerprint = undefined;
                ctx.proposedPlanBlocks = makeProposedPlanBlockTracker();
                ctx.reasoningAnnounced = false;
              }
              ctx.session = {
                ...ctx.session,
                status: "running",
                activeTurnId: turnId,
                updatedAt: yield* nowIso,
                ...(displayModel ? { model: displayModel } : {}),
              };

              if (steeringTurnId === undefined) {
                yield* offerRuntimeEvent({
                  type: "turn.started",
                  ...(yield* makeEventStamp()),
                  provider: PROVIDER,
                  threadId: input.threadId,
                  turnId,
                  payload: displayModel ? { model: displayModel } : {},
                });
              }

              return {
                acp: ctx.acp,
                acpSessionId: ctx.acpSessionId,
                sessionContext: ctx,
                displayModel,
                isSteering: steeringTurnId !== undefined,
                messageId: input.messageId,
                promptParts,
                previousCollaborationInstructions,
                sentCollaborationInstructions,
                turnId,
              };
            }).pipe(
              Effect.tapCause(() =>
                Effect.gen(function* () {
                  const liveCtx = sessions.get(input.threadId);
                  if (!liveCtx) {
                    return;
                  }
                  yield* settlePromptInFlight(input.threadId, turnId, liveCtx.acpSessionId, {
                    errorMessage: "Grok prompt preparation failed.",
                    emitTurnCompletion: false,
                  });
                }),
              ),
            );
          }),
        );
        const promptSettled = yield* Ref.make(false);
        const promptRpcSucceeded = yield* Ref.make(false);
        const promptResultRef = yield* Ref.make<EffectAcpSchema.PromptResponse | undefined>(
          undefined,
        );
        const promptFailureMessageRef = yield* Ref.make<string | undefined>(undefined);
        const promptConsumptionProven = yield* Ref.make(false);
        const nativePromptDispatched = yield* Deferred.make<void>();

        return yield* Effect.gen(function* () {
          const promptRequest = prepared.acp
            .prompt(
              {
                ...(prepared.messageId !== undefined ? { messageId: prepared.messageId } : {}),
                prompt: prepared.promptParts,
              },
              {
                onNativeDispatch: Effect.sync(() => {
                  if (prepared.sentCollaborationInstructions !== undefined) {
                    prepared.sessionContext.lastDeliveredCollaborationInstructions =
                      prepared.sentCollaborationInstructions;
                  }
                }).pipe(
                  Effect.andThen(Deferred.succeed(nativePromptDispatched, undefined)),
                  Effect.andThen(options?.onNativeDispatch ?? Effect.void),
                ),
              },
            )
            .pipe(
              Effect.tap((promptResult) =>
                Effect.uninterruptible(
                  Effect.all([
                    Ref.set(promptResultRef, promptResult),
                    Ref.set(promptRpcSucceeded, true),
                  ]),
                ),
              ),
              Effect.catch((error) =>
                Effect.gen(function* () {
                  if (
                    prepared.sentCollaborationInstructions !== undefined &&
                    prepared.sessionContext.lastDeliveredCollaborationInstructions ===
                      prepared.sentCollaborationInstructions
                  ) {
                    prepared.sessionContext.lastDeliveredCollaborationInstructions =
                      prepared.previousCollaborationInstructions;
                  }
                  const mapped = mapAcpToAdapterError(
                    PROVIDER,
                    input.threadId,
                    "session/prompt",
                    error,
                  );
                  const consumed = yield* Ref.get(promptConsumptionProven);
                  const deliveryError =
                    prepared.isSteering && prepared.messageId !== undefined && !consumed
                      ? new ProviderAdapterRequestError({
                          provider: PROVIDER,
                          method: "session/prompt",
                          detail: "Grok ended the queued prompt before the model consumed it.",
                          failureKind: "retryable-upstream",
                          cause: mapped,
                        })
                      : mapped;
                  yield* Ref.set(promptFailureMessageRef, deliveryError.message);
                  const current = sessions.get(input.threadId);
                  if (current?.acpSessionId === prepared.acpSessionId && !current.stopped) {
                    yield* prepared.acp.drainEvents;
                  }
                  return yield* deliveryError;
                }),
              ),
            );
          // Stop/session replacement and prompt admission share this lock. A
          // Stop that wins first marks the turn and rejects this prompt; a
          // prompt that wins first reaches ACP before Stop can snapshot and
          // cancel the session, so no queued follow-up can slip in afterwards.
          const promptAdmission = yield* withThreadLock(
            input.threadId,
            Effect.gen(function* () {
              const liveSteerTarget = input.liveSteerTarget;
              const liveCtx = sessions.get(input.threadId);
              const liveContextChanged =
                liveCtx === undefined ||
                liveCtx !== prepared.sessionContext ||
                liveCtx.acpSessionId !== prepared.acpSessionId ||
                liveCtx.stopped ||
                liveCtx.interruptedTurnIds.has(prepared.turnId);
              const liveSteerTargetChanged =
                liveSteerTarget !== undefined &&
                (liveSteerTarget.providerInstanceId !== boundInstanceId ||
                  liveCtx === undefined ||
                  liveCtx.session.status !== "running" ||
                  liveCtx.activeTurnId !== liveSteerTarget.activeTurnId ||
                  liveCtx.session.activeTurnId !== liveSteerTarget.activeTurnId);
              if (liveContextChanged || liveSteerTargetChanged) {
                // Preparation reserved one prompt slot. If the same native
                // session moved on meanwhile, release only that reservation
                // and leave the successor's turn state untouched.
                if (liveCtx?.acpSessionId === prepared.acpSessionId) {
                  liveCtx.promptsInFlight = Math.max(0, liveCtx.promptsInFlight - 1);
                }
                if (
                  !prepared.isSteering &&
                  liveCtx?.acpSessionId === prepared.acpSessionId &&
                  liveCtx.interruptedTurnIds.has(prepared.turnId)
                ) {
                  yield* settlePromptInFlight(
                    input.threadId,
                    prepared.turnId,
                    prepared.acpSessionId,
                    {
                      completedStopReason: "cancelled",
                      settleAllPrompts: true,
                    },
                  );
                  yield* Ref.set(promptSettled, true);
                  return {
                    _tag: "CancelledBeforeAdmission" as const,
                    turn: {
                      threadId: input.threadId,
                      turnId: prepared.turnId,
                      resumeCursor: liveCtx.session.resumeCursor,
                    },
                  };
                }
                yield* Ref.set(promptSettled, true);
                return yield* new ProviderAdapterRequestError({
                  provider: PROVIDER,
                  method: prepared.isSteering ? "turn/steer" : "session/prompt",
                  detail:
                    liveSteerTarget !== undefined
                      ? `Live steer target '${liveSteerTarget.activeTurnId}' is no longer the active Grok turn for thread '${input.threadId}'.`
                      : `Grok session changed before prompt admission for thread '${input.threadId}'.`,
                });
              }

              if (prepared.messageId !== undefined) {
                liveCtx?.pendingMessageDeliveries.set(prepared.messageId, {
                  turnId: prepared.turnId,
                  consumed: promptConsumptionProven,
                });
                liveCtx?.failedQueuedPromptAdmissions.delete(prepared.messageId);
                if (liveCtx !== undefined) {
                  yield* signalQueueOrLifecycleChange(liveCtx);
                }
              }
              const fiber = yield* promptRequest.pipe(Effect.forkChild({ startImmediately: true }));
              yield* Effect.raceFirst(
                Deferred.await(nativePromptDispatched),
                Fiber.await(fiber).pipe(Effect.asVoid),
              );
              return { _tag: "Dispatched" as const, fiber };
            }),
          );
          if (promptAdmission._tag === "CancelledBeforeAdmission") {
            return promptAdmission.turn;
          }
          const result = yield* Fiber.join(promptAdmission.fiber);

          const consumptionProven = yield* Ref.get(promptConsumptionProven);
          const deliveryContext = sessions.get(input.threadId);
          const deliveryContextStillLive =
            deliveryContext === prepared.sessionContext &&
            !deliveryContext.stopped &&
            !deliveryContext.interruptedTurnIds.has(prepared.turnId);
          const cancelledBeforeModelConsumption =
            prepared.isSteering &&
            prepared.messageId !== undefined &&
            !consumptionProven &&
            (result.stopReason === "cancelled" || !deliveryContextStillLive);
          if (cancelledBeforeModelConsumption) {
            const detail = "Grok cancelled the queued prompt before the model consumed it.";
            yield* Ref.set(promptRpcSucceeded, false);
            yield* Ref.set(promptFailureMessageRef, detail);
            return yield* new ProviderAdapterRequestError({
              provider: PROVIDER,
              method: "session/prompt",
              detail,
              // This is a transient delivery race, not a failed user turn.
              // Route the durable obligation through the uncapped short retry
              // path so the successful signoff remains ready while every
              // never-consumed follow-up is delivered in a fresh turn.
              failureKind: "retryable-upstream",
            });
          }

          const acceptedTurn = {
            threadId: input.threadId,
            turnId: prepared.turnId,
          };
          // A successful session/prompt response is Grok ACP's durable proof
          // that this exact message was accepted. Local finalization below is
          // best-effort after that boundary: surfacing its failure would make
          // the delivery queue replay a prompt Grok already received.
          if (input.messageId !== undefined) {
            const liveCtx = sessions.get(input.threadId);
            const firstConsumptionProof = yield* Ref.modify(
              promptConsumptionProven,
              (proven) => [!proven, true] as const,
            );
            if (liveCtx?.acpSessionId === prepared.acpSessionId) {
              liveCtx.pendingMessageDeliveries.delete(input.messageId);
              liveCtx.failedQueuedPromptAdmissions.delete(input.messageId);
              liveCtx.pendingQueuedPromotionInterjections.delete(input.messageId);
              addBoundedSetEntry(liveCtx.confirmedQueuedPromotionIds, input.messageId);
              yield* signalQueueOrLifecycleChange(liveCtx);
            }
            if (firstConsumptionProof) {
              yield* offerRuntimeEvent({
                type: "message.delivered",
                ...(yield* makeEventStamp()),
                provider: PROVIDER,
                threadId: input.threadId,
                turnId: prepared.turnId,
                payload: { messageId: input.messageId },
              });
            }
          }

          const finalizedTurn = yield* preserveAcceptedGrokTurn(
            withThreadLock(
              input.threadId,
              Effect.gen(function* () {
                const ctx = yield* requireSession(input.threadId);
                if (ctx.acpSessionId !== prepared.acpSessionId) {
                  yield* settlePromptInFlight(
                    input.threadId,
                    prepared.turnId,
                    prepared.acpSessionId,
                    {
                      errorMessage: "Grok session changed before the turn completed.",
                      settleAllPrompts: true,
                    },
                  );
                  yield* Ref.set(promptSettled, true);
                  return yield* new ProviderAdapterRequestError({
                    provider: PROVIDER,
                    method: "session/prompt",
                    detail: "Grok session changed before the turn completed.",
                  });
                }
                // Keep prompt settlement atomic with respect to Stop and steering.
                // `drainEvents` pushes an explicit EventStreamBarrier into the ACP
                // queue so every prior runtime event is processed deterministically.
                yield* prepared.acp.drainEvents;
                if (ctx.interruptedTurnIds.has(prepared.turnId)) {
                  // Do not mark settled until the session is actually ready —
                  // otherwise Stop can race the ensuring block and leave a
                  // zombie "running" turn that queues every follow-up forever.
                  yield* settlePromptInFlight(
                    input.threadId,
                    prepared.turnId,
                    prepared.acpSessionId,
                    {
                      completedStopReason: "cancelled",
                      settleAllPrompts: true,
                    },
                  );
                  yield* Ref.set(promptSettled, true);
                  return {
                    threadId: input.threadId,
                    turnId: prepared.turnId,
                    resumeCursor: ctx.session.resumeCursor,
                  };
                }

                if (
                  ctx.promptsInFlight <= 0 ||
                  ctx.activeTurnId !== prepared.turnId ||
                  ctx.session.activeTurnId !== prepared.turnId
                ) {
                  yield* Ref.set(promptSettled, true);
                  return {
                    threadId: input.threadId,
                    turnId: prepared.turnId,
                    resumeCursor: ctx.session.resumeCursor,
                  };
                }

                appendPromptResultToTurn(ctx, prepared.turnId, prepared.promptParts, result);
                ctx.session = {
                  ...ctx.session,
                  status: "running",
                  activeTurnId: prepared.turnId,
                  updatedAt: yield* nowIso,
                  ...(prepared.displayModel ? { model: prepared.displayModel } : {}),
                };
                const remainingPrompts = Math.max(0, ctx.promptsInFlight - 1);
                ctx.promptsInFlight = remainingPrompts;

                // Only the last remaining prompt settles the turn. A steer-
                // superseded prompt resolving while another is in flight or
                // pending must leave the merged turn running.
                if (
                  remainingPrompts === 0 &&
                  ctx.activeTurnId === prepared.turnId &&
                  ctx.session.activeTurnId === prepared.turnId
                ) {
                  if (ctx.interruptedTurnIds.has(prepared.turnId)) {
                    yield* Ref.set(promptSettled, true);
                    return {
                      threadId: input.threadId,
                      turnId: prepared.turnId,
                      resumeCursor: ctx.session.resumeCursor,
                    };
                  }
                  const completedAt = yield* nowIso;
                  const { activeTurnId: _completedTurnId, ...readySession } = ctx.session;
                  ctx.activeTurnId = undefined;
                  ctx.session = {
                    ...readySession,
                    status: "ready",
                    updatedAt: completedAt,
                    ...(prepared.displayModel ? { model: prepared.displayModel } : {}),
                  };
                  const completedStopReason = completedStopReasonFromPromptResponse(result);
                  yield* offerRuntimeEvent({
                    type: "turn.completed",
                    ...(yield* makeEventStamp()),
                    provider: PROVIDER,
                    threadId: input.threadId,
                    turnId: prepared.turnId,
                    payload: {
                      state: result.stopReason === "cancelled" ? "cancelled" : "completed",
                      stopReason: completedStopReason,
                    },
                  });
                  yield* emitGrokAccountUsage(ctx.acp, input.threadId, prepared.turnId).pipe(
                    Effect.forkIn(ctx.scope),
                  );
                  yield* emitGrokTokenUsage(
                    ctx.acp,
                    input.threadId,
                    ctx.acpSessionId,
                    prepared.turnId,
                  ).pipe(Effect.forkIn(ctx.scope));
                  ctx.interruptedTurnIds.delete(prepared.turnId);
                  yield* Ref.set(promptSettled, true);
                } else if (remainingPrompts > 0) {
                  yield* Ref.set(promptSettled, true);
                }

                return {
                  threadId: input.threadId,
                  turnId: prepared.turnId,
                  resumeCursor: ctx.session.resumeCursor,
                };
              }),
            ),
            acceptedTurn,
            { threadId: input.threadId, turnId: prepared.turnId },
          );

          return finalizedTurn;
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              if (prepared.messageId !== undefined) {
                const liveCtx = sessions.get(input.threadId);
                const pendingDelivery = liveCtx?.pendingMessageDeliveries.get(prepared.messageId);
                if (
                  liveCtx?.acpSessionId === prepared.acpSessionId &&
                  pendingDelivery?.turnId === prepared.turnId &&
                  pendingDelivery.consumed === promptConsumptionProven
                ) {
                  liveCtx.pendingMessageDeliveries.delete(prepared.messageId);
                  const [consumed, rpcSucceeded, failureMessage] = yield* Effect.all([
                    Ref.get(promptConsumptionProven),
                    Ref.get(promptRpcSucceeded),
                    Ref.get(promptFailureMessageRef),
                  ]);
                  if (!consumed && !rpcSucceeded && !liveCtx.stopped) {
                    liveCtx.confirmedQueuedPromotionIds.delete(prepared.messageId);
                    liveCtx.pendingQueuedPromotionInterjections.delete(prepared.messageId);
                    setBoundedMapEntry(
                      liveCtx.failedQueuedPromptAdmissions,
                      prepared.messageId,
                      failureMessage ?? "Grok ended the queued prompt before accepting it.",
                    );
                  }
                  yield* signalQueueOrLifecycleChange(liveCtx);
                }
              }
              if (yield* Ref.get(promptSettled)) {
                return;
              }

              if (yield* Ref.get(promptRpcSucceeded)) {
                const promptResult = yield* Ref.get(promptResultRef);
                if (promptResult === undefined) {
                  return;
                }
                yield* withThreadLock(
                  input.threadId,
                  Effect.gen(function* () {
                    const ctx = yield* requireSession(input.threadId);
                    if (ctx.acpSessionId !== prepared.acpSessionId) {
                      yield* settlePromptInFlight(
                        input.threadId,
                        prepared.turnId,
                        prepared.acpSessionId,
                        {
                          errorMessage: "Grok session changed before the turn completed.",
                          settleAllPrompts: true,
                        },
                      );
                      return;
                    }
                    if (ctx.interruptedTurnIds.has(prepared.turnId)) {
                      yield* settlePromptInFlight(
                        input.threadId,
                        prepared.turnId,
                        prepared.acpSessionId,
                        {
                          completedStopReason: "cancelled",
                          settleAllPrompts: true,
                        },
                      );
                      return;
                    }
                    if (
                      ctx.promptsInFlight <= 0 ||
                      ctx.activeTurnId !== prepared.turnId ||
                      ctx.session.activeTurnId !== prepared.turnId
                    ) {
                      return;
                    }
                    appendPromptResultToTurn(
                      ctx,
                      prepared.turnId,
                      prepared.promptParts,
                      promptResult,
                    );
                    yield* settlePromptInFlight(
                      input.threadId,
                      prepared.turnId,
                      prepared.acpSessionId,
                      {
                        completedStopReason: completedStopReasonFromPromptResponse(promptResult),
                      },
                    );
                  }),
                );
                return;
              }

              const errorMessage = yield* Ref.get(promptFailureMessageRef);
              yield* withThreadLock(
                input.threadId,
                settlePromptInFlight(input.threadId, prepared.turnId, prepared.acpSessionId, {
                  errorMessage: errorMessage ?? "Grok prompt request failed.",
                }),
              );
            }).pipe(Effect.catch(() => Effect.void)),
          ),
        );
      });

    const interruptTurn: GrokAdapterShape["interruptTurn"] = (threadId, turnId) =>
      Effect.gen(function* () {
        const observed = yield* Effect.sync(() => {
          const ctx = sessions.get(threadId);
          if (!ctx || ctx.stopped) {
            return {
              _tag: "Proceed" as const,
              acpSessionId: undefined,
              interruptedTurnId: turnId,
            };
          }
          const activeTurnId = ctx.activeTurnId ?? ctx.session.activeTurnId;
          if (turnId !== undefined && activeTurnId !== undefined && activeTurnId !== turnId) {
            return { _tag: "Ignore" as const };
          }
          const interruptedTurnId = turnId ?? activeTurnId;
          if (interruptedTurnId !== undefined) {
            addBoundedSetEntry(ctx.interruptedTurnIds, interruptedTurnId);
          }
          return {
            _tag: "Proceed" as const,
            acpSessionId: ctx.acpSessionId,
            interruptedTurnId,
          };
        });
        if (observed._tag === "Ignore") {
          return;
        }

        yield* withThreadLock(
          threadId,
          Effect.gen(function* () {
            const ctx = yield* requireSession(threadId);
            if (observed.acpSessionId !== undefined && ctx.acpSessionId !== observed.acpSessionId) {
              return;
            }
            const activeTurnId = ctx.activeTurnId ?? ctx.session.activeTurnId;
            if (turnId !== undefined && activeTurnId !== undefined && activeTurnId !== turnId) {
              return;
            }
            if (
              observed.interruptedTurnId !== undefined &&
              activeTurnId !== undefined &&
              activeTurnId !== observed.interruptedTurnId
            ) {
              return;
            }
            const interruptedTurnId =
              observed.interruptedTurnId ?? turnId ?? activeTurnId ?? ctx.session.activeTurnId;
            yield* settlePendingApprovalsAsCancelled(ctx.pendingApprovals);
            yield* settlePendingUserInputsAsCancelled(ctx.pendingUserInputs);
            yield* Effect.ignore(
              ctx.acp.cancel.pipe(
                Effect.mapError((error) =>
                  mapAcpToAdapterError(PROVIDER, threadId, "session/cancel", error),
                ),
              ),
            );
            if (interruptedTurnId) {
              addBoundedSetEntry(ctx.interruptedTurnIds, interruptedTurnId);
              yield* settlePromptInFlight(threadId, interruptedTurnId, ctx.acpSessionId, {
                completedStopReason: "cancelled",
                settleAllPrompts: true,
              });
            } else if (
              ctx.promptsInFlight > 0 ||
              ctx.session.status === "running" ||
              ctx.session.status === "connecting"
            ) {
              const updatedAt = yield* nowIso;
              ctx.promptsInFlight = 0;
              ctx.activeTurnId = undefined;
              const { activeTurnId: _activeTurnId, ...readySession } = ctx.session;
              ctx.session = {
                ...readySession,
                status: "ready",
                updatedAt,
              };
              yield* signalQueueOrLifecycleChange(ctx);
            }
          }),
        );
      });

    const respondToRequest: GrokAdapterShape["respondToRequest"] = (
      threadId,
      requestId,
      decision,
    ) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        const pending = ctx.pendingApprovals.get(requestId);
        if (!pending) {
          return yield* new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "session/request_permission",
            detail: `Unknown pending approval request: ${requestId}`,
          });
        }
        yield* Deferred.succeed(pending.decision, decision);
      });

    const respondToUserInput: GrokAdapterShape["respondToUserInput"] = (
      threadId,
      requestId,
      answers,
      options,
    ) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        const pending = ctx.pendingUserInputs.get(requestId);
        if (!pending) {
          return yield* new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "_x.ai/ask_user_question",
            detail: `Unknown pending user-input request: ${requestId}`,
          });
        }
        yield* Deferred.succeed(pending.resolution, {
          _tag: "answered",
          answers,
          automatic: options?.automatic,
        });
      });

    const stopTask: NonNullable<GrokAdapterShape["stopTask"]> = (threadId, taskId) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        const payload = grokTaskKillPayload({
          sessionId: ctx.acpSessionId,
          taskId: String(taskId),
        });
        yield* ctx.acp
          .request(GROK_TASK_KILL_METHODS[0], payload)
          .pipe(
            Effect.mapError((error) =>
              mapAcpToAdapterError(PROVIDER, threadId, GROK_TASK_KILL_METHODS[0], error),
            ),
          );
      });

    const readThread: GrokAdapterShape["readThread"] = (threadId) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        return { threadId, turns: ctx.turns };
      });

    const rollbackThread: GrokAdapterShape["rollbackThread"] = (threadId, numTurns) =>
      Effect.gen(function* () {
        yield* requireSession(threadId);
        if (!Number.isInteger(numTurns) || numTurns < 1) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "rollbackThread",
            issue: "numTurns must be an integer >= 1.",
          });
        }
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "thread/rollback",
          detail: "Grok ACP sessions do not support provider-side rollback yet.",
        });
      });

    const stopSession: GrokAdapterShape["stopSession"] = (threadId) =>
      Effect.gen(function* () {
        // Do not wait for the turn lock. sendTurn holds it while draining, and
        // Stop must still be able to kill the ACP process.
        const ctx = sessions.get(threadId);
        if (!ctx) {
          return;
        }
        yield* stopSessionInternal(ctx);
      });

    const listSessions: GrokAdapterShape["listSessions"] = () =>
      Effect.sync(() => Array.from(sessions.values(), (c) => ({ ...c.session })));

    const hasSession: GrokAdapterShape["hasSession"] = (threadId) =>
      Effect.sync(() => {
        const c = sessions.get(threadId);
        return c !== undefined && !c.stopped;
      });

    const stopAll: GrokAdapterShape["stopAll"] = () =>
      Effect.forEach(Array.from(sessions.values()), stopSessionInternal, { discard: true });

    yield* Effect.addFinalizer(() =>
      Effect.ignore(stopAll()).pipe(
        Effect.tap(() => PubSub.shutdown(runtimeEventPubSub)),
        Effect.tap(() => managedNativeEventLogger?.close() ?? Effect.void),
      ),
    );

    const streamEvents = Stream.fromPubSub(runtimeEventPubSub);

    return {
      provider: PROVIDER,
      capabilities: {
        sessionModelSwitch: "in-session",
        taskStop: true,
        messageDeliveryReceipts: true,
        threadRollback: false,
      },
      startSession,
      sendTurn,
      interruptTurn,
      promoteQueuedTurn,
      stopTask,
      readThread,
      rollbackThread,
      respondToRequest,
      respondToUserInput,
      stopSession,
      listSessions,
      hasSession,
      stopAll,
      streamEvents,
    } satisfies GrokAdapterShape;
  });
}
