/**
 * Session startup, ACP extension/permission callbacks, and runtime notification
 * stream wiring for the Grok ACP adapter.
 *
 * @module grokAdapter/sessionStartup
 */
import {
  ApprovalRequestId,
  MessageId,
  type ProviderApprovalDecision,
  type ProviderSession,
  RuntimeRequestId,
} from "@t3tools/contracts";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as McpProviderSession from "../../../mcp/McpProviderSession.ts";
import { ProviderAdapterProcessError, ProviderAdapterValidationError } from "../../Errors.ts";
import { resolveGrokPermissionAction } from "../../GrokCollaboration.ts";
import { type GrokAdapterShape } from "../../Services/GrokAdapter.ts";
import { addBoundedSetEntry, mapAcpToAdapterError } from "../../acp/AcpAdapterSupport.ts";
import {
  makeAcpAssistantItemEvent,
  makeAcpContentDeltaEvent,
  makeAcpReasoningItemEvent,
  makeAcpRequestOpenedEvent,
  makeAcpRequestResolvedEvent,
  makeAcpToolCallEvent,
} from "../../acp/AcpCoreRuntimeEvents.ts";
import { parsePermissionRequest } from "../../acp/AcpRuntimeModel.ts";
import { applyAcpRequestedSessionMode } from "../../acp/AcpSessionModes.ts";
import {
  applyGrokAcpModelSelection,
  currentGrokModelIdFromSessionSetup,
  makeGrokAcpRuntime,
  resolveGrokAcpBaseModelId,
} from "../../acp/GrokAcpSupport.ts";
import { GROK_BACKGROUND_TASK_NOTIFICATION_METHODS } from "../../acp/GrokBackgroundTasks.ts";
import { grokTokenUsageFromUsageUpdate } from "../../acp/GrokUsage.ts";
import {
  extractXAiAskUserQuestions,
  makeXAiAskUserQuestionCancelledResponse,
  makeXAiAskUserQuestionResponse,
  XAiAskUserQuestionRequest,
  XAiQueueChangedNotification,
} from "../../acp/XAiAcpExtension.ts";
import { makeProposedPlanBlockTracker } from "../../proposedPlanBlocks.ts";
import { mapKnownProviderFailure } from "../../providerFailureMessage.ts";
import {
  encodeJsonStringForDiagnostics,
  GROK_RESUME_VERSION,
  type GrokAdapterRuntime,
  type GrokSessionContext,
  parseGrokResume,
  type PendingApproval,
  type PendingUserInput,
  type PendingUserInputResolution,
  PROVIDER,
  resolveNotificationTurnId,
  resolveSessionCallbackTurnId,
  selectAutoApprovedPermissionOption,
  selectPermissionOptionId,
} from "./sessionRuntime.ts";

export function makeGrokSessionStartup(runtime: GrokAdapterRuntime) {
  const {
    grokSettings,
    options,
    boundInstanceId,
    path,
    childProcessSpawner,
    crypto,
    nativeEventLogger,
    makeAcpNativeLoggers,
    sessions,
    nowIso,
    randomUUIDv4,
    makeEventStamp,
    mapAcpCallbackFailure,
    offerRuntimeEvent,
    emitGrokAccountUsage,
    emitGrokTokenUsage,
    emitGrokBackgroundTaskFromNotification,
    withThreadLock,
    signalQueueOrLifecycleChange,
    logNative,
    emitPlanUpdate,
    stopSessionInternal,
  } = runtime;

  const startSession: GrokAdapterShape["startSession"] = (input) =>
    withThreadLock(
      input.threadId,
      Effect.gen(function* () {
        if (input.provider !== undefined && input.provider !== PROVIDER) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: `Expected provider '${PROVIDER}' but received '${input.provider}'.`,
          });
        }
        if (!input.cwd?.trim()) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: "cwd is required and must be non-empty.",
          });
        }

        const cwd = path.resolve(input.cwd.trim());
        const grokModelSelection =
          input.modelSelection?.instanceId === boundInstanceId ? input.modelSelection : undefined;
        const existing = sessions.get(input.threadId);
        if (existing) {
          yield* stopSessionInternal(existing);
        }

        const pendingApprovals = new Map<ApprovalRequestId, PendingApproval>();
        const pendingUserInputs = new Map<ApprovalRequestId, PendingUserInput>();
        const sessionScope = yield* Scope.make("sequential");
        let sessionScopeTransferred = false;
        yield* Effect.addFinalizer(() =>
          sessionScopeTransferred ? Effect.void : Scope.close(sessionScope, Exit.void),
        );

        const resumeState = parseGrokResume(input.resumeCursor);
        const resumeSessionId = resumeState?.sessionId;
        const acpNativeLoggers = makeAcpNativeLoggers({
          nativeEventLogger,
          provider: PROVIDER,
          threadId: input.threadId,
        });

        const mcpSession = McpProviderSession.readMcpProviderSession(input.threadId);
        const acp = yield* makeGrokAcpRuntime({
          grokSettings,
          sollaThreadId: input.threadId,
          ...(input.scratchDir ? { sollaScratchDir: input.scratchDir } : {}),
          ...(options?.environment ? { environment: options.environment } : {}),
          childProcessSpawner,
          cwd,
          ...(resumeSessionId && resumeState.fork
            ? { forkSessionId: resumeSessionId }
            : resumeSessionId
              ? { resumeSessionId }
              : {}),
          clientInfo: { name: "t3-code", version: "0.0.0" },
          ...(mcpSession
            ? {
                mcpServers: [
                  {
                    type: "http" as const,
                    name: "t3-code",
                    url: mcpSession.endpoint,
                    headers: [
                      {
                        name: "Authorization",
                        value: mcpSession.authorizationHeader,
                      },
                    ],
                  },
                ],
              }
            : {}),
          ...acpNativeLoggers,
        }).pipe(
          Effect.provideService(Crypto.Crypto, crypto),
          Effect.provideService(Scope.Scope, sessionScope),
          Effect.mapError(
            (cause) =>
              new ProviderAdapterProcessError({
                provider: PROVIDER,
                threadId: input.threadId,
                detail: mapKnownProviderFailure(cause.message) ?? cause.message,
                cause,
              }),
          ),
        );
        const started = yield* Effect.gen(function* () {
          yield* Effect.forEach(
            GROK_BACKGROUND_TASK_NOTIFICATION_METHODS,
            (method) =>
              acp.handleExtNotification(method, Schema.Unknown, (params) =>
                Effect.gen(function* () {
                  yield* logNative(input.threadId, method, params);
                  const liveCtx = sessions.get(input.threadId);
                  if (!liveCtx) return;
                  yield* emitGrokBackgroundTaskFromNotification(liveCtx, method, params);
                }).pipe(
                  Effect.catch((cause) =>
                    Effect.logError("Failed to process Grok background-task notification.", {
                      cause,
                      method,
                    }),
                  ),
                ),
              ),
            { discard: true },
          );
          yield* acp.handleExtNotification(
            "x.ai/queue/changed",
            XAiQueueChangedNotification,
            (notification) =>
              Effect.gen(function* () {
                if (options?.beforeQueueSnapshotCommit !== undefined) {
                  yield* options.beforeQueueSnapshotCommit(notification);
                }
                yield* logNative(input.threadId, "_x.ai/queue/changed", notification);
                const liveCtx = sessions.get(input.threadId);
                if (!liveCtx || liveCtx.acpSessionId !== notification.sessionId) return;

                const nextQueuedPromptVersions = new Map(
                  notification.entries.map((entry) => [entry.id, entry.version]),
                );
                for (const messageId of liveCtx.queuedPromptVersions.keys()) {
                  if (
                    !nextQueuedPromptVersions.has(messageId) &&
                    notification.runningPromptId === messageId
                  ) {
                    liveCtx.pendingQueuedPromotionInterjections.delete(messageId);
                    addBoundedSetEntry(liveCtx.confirmedQueuedPromotionIds, messageId);
                  }
                }
                for (const messageId of nextQueuedPromptVersions.keys()) {
                  liveCtx.confirmedQueuedPromotionIds.delete(messageId);
                  liveCtx.failedQueuedPromptAdmissions.delete(messageId);
                }
                liveCtx.queuedPromptVersions = nextQueuedPromptVersions;
                liveCtx.queueRunningPromptId = notification.runningPromptId;
                liveCtx.queueSnapshotSequence += 1;
                // `entries` are only waiting in Grok's native queue. They have
                // not entered the model's active context yet, so treating
                // them as delivered drops T3's durable recovery obligation
                // and can strand every follow-up behind a long-running turn.
                // The running prompt is the only row this notification proves
                // Grok has actually begun consuming.
                const runningMessageId = notification.runningPromptId;
                if (runningMessageId) {
                  const messageId = runningMessageId;
                  addBoundedSetEntry(liveCtx.confirmedQueuedPromotionIds, messageId);
                  liveCtx.failedQueuedPromptAdmissions.delete(messageId);
                  liveCtx.pendingQueuedPromotionInterjections.delete(messageId);
                  const pendingDelivery = liveCtx.pendingMessageDeliveries.get(messageId);
                  if (pendingDelivery !== undefined) {
                    yield* Ref.set(pendingDelivery.consumed, true);
                    liveCtx.pendingMessageDeliveries.delete(messageId);
                    yield* offerRuntimeEvent({
                      type: "message.delivered",
                      ...(yield* makeEventStamp()),
                      provider: PROVIDER,
                      threadId: input.threadId,
                      turnId: pendingDelivery.turnId,
                      payload: { messageId: MessageId.make(messageId) },
                    });
                  }
                }
                yield* signalQueueOrLifecycleChange(liveCtx);
              }).pipe(
                Effect.catch((cause) =>
                  Effect.logError("Failed to process Grok queue notification.", { cause }),
                ),
              ),
          );
          yield* Effect.forEach(
            ["x.ai/ask_user_question"] as const,
            (method) =>
              acp.handleExtRequest(method, XAiAskUserQuestionRequest, (params) =>
                mapAcpCallbackFailure(
                  Effect.gen(function* () {
                    yield* logNative(input.threadId, method, params);
                    const requestId = ApprovalRequestId.make(yield* randomUUIDv4);
                    const runtimeRequestId = RuntimeRequestId.make(requestId);
                    const resolution = yield* Deferred.make<PendingUserInputResolution>();
                    const turnId = resolveSessionCallbackTurnId(sessions, input.threadId);
                    pendingUserInputs.set(requestId, { resolution });
                    yield* offerRuntimeEvent({
                      type: "user-input.requested",
                      ...(yield* makeEventStamp()),
                      provider: PROVIDER,
                      threadId: input.threadId,
                      turnId,
                      requestId: runtimeRequestId,
                      payload: { questions: extractXAiAskUserQuestions(params) },
                      raw: {
                        source: "acp.grok.extension",
                        method,
                        payload: params,
                      },
                    });
                    const resolved = yield* Deferred.await(resolution);
                    pendingUserInputs.delete(requestId);
                    const resolvedAnswers = resolved._tag === "answered" ? resolved.answers : {};
                    yield* offerRuntimeEvent({
                      type: "user-input.resolved",
                      ...(yield* makeEventStamp()),
                      provider: PROVIDER,
                      threadId: input.threadId,
                      turnId,
                      requestId: runtimeRequestId,
                      payload: { answers: resolvedAnswers },
                      raw: {
                        source: "acp.grok.extension",
                        method,
                        payload: params,
                      },
                    });
                    switch (resolved._tag) {
                      case "answered":
                        return makeXAiAskUserQuestionResponse(params, resolved.answers, {
                          automatic: resolved.automatic,
                        });
                      case "cancelled":
                        return makeXAiAskUserQuestionCancelledResponse();
                    }
                  }),
                ),
              ),
            { discard: true },
          );
          yield* acp.handleRequestPermission((params) =>
            mapAcpCallbackFailure(
              Effect.gen(function* () {
                yield* logNative(input.threadId, "session/request_permission", params);
                const liveCtx = sessions.get(input.threadId);
                const permissionRequest = parsePermissionRequest(params);
                const permissionAction = resolveGrokPermissionAction({
                  runtimeMode: liveCtx?.session.runtimeMode ?? input.runtimeMode,
                  interactionMode: liveCtx?.interactionMode,
                  kind: permissionRequest.kind,
                });
                if (permissionAction === "allow") {
                  const autoApprovedOptionId = selectAutoApprovedPermissionOption(params);
                  if (autoApprovedOptionId !== undefined) {
                    return {
                      outcome: {
                        outcome: "selected" as const,
                        optionId: autoApprovedOptionId,
                      },
                    };
                  }
                }
                if (permissionAction === "deny") {
                  const rejectedOptionId = selectPermissionOptionId(params, "decline");
                  return {
                    outcome: rejectedOptionId
                      ? {
                          outcome: "selected" as const,
                          optionId: rejectedOptionId,
                        }
                      : ({ outcome: "cancelled" } as const),
                  };
                }
                const requestId = ApprovalRequestId.make(yield* randomUUIDv4);
                const runtimeRequestId = RuntimeRequestId.make(requestId);
                const decision = yield* Deferred.make<ProviderApprovalDecision>();
                const turnId = resolveSessionCallbackTurnId(sessions, input.threadId);
                pendingApprovals.set(requestId, { decision });
                yield* offerRuntimeEvent(
                  makeAcpRequestOpenedEvent({
                    stamp: yield* makeEventStamp(),
                    provider: PROVIDER,
                    threadId: input.threadId,
                    turnId,
                    requestId: runtimeRequestId,
                    permissionRequest,
                    detail:
                      permissionRequest.detail ??
                      encodeJsonStringForDiagnostics(params)?.slice(0, 2000) ??
                      "[unserializable params]",
                    args: params,
                    source: "acp.jsonrpc",
                    method: "session/request_permission",
                    rawPayload: params,
                  }),
                );
                const resolved = yield* Deferred.await(decision);
                pendingApprovals.delete(requestId);
                yield* offerRuntimeEvent(
                  makeAcpRequestResolvedEvent({
                    stamp: yield* makeEventStamp(),
                    provider: PROVIDER,
                    threadId: input.threadId,
                    turnId,
                    requestId: runtimeRequestId,
                    permissionRequest,
                    decision: resolved,
                  }),
                );
                const selectedOptionId =
                  resolved === "cancel" ? undefined : selectPermissionOptionId(params, resolved);
                return {
                  outcome: selectedOptionId
                    ? {
                        outcome: "selected" as const,
                        optionId: selectedOptionId,
                      }
                    : ({ outcome: "cancelled" } as const),
                };
              }),
            ),
          );
          return yield* acp.start();
        }).pipe(
          Effect.mapError((error) =>
            mapAcpToAdapterError(PROVIDER, input.threadId, "session/start", error),
          ),
        );

        const requestedStartModelId = grokModelSelection?.model
          ? resolveGrokAcpBaseModelId(grokModelSelection.model)
          : undefined;
        const boundSelection = yield* applyGrokAcpModelSelection({
          runtime: acp,
          currentModelId: currentGrokModelIdFromSessionSetup(started.sessionSetupResult),
          requestedModelId: requestedStartModelId,
          requestedEffort: getModelSelectionStringOptionValue(grokModelSelection, "effort"),
          sessionSetupResult: started.sessionSetupResult,
          mapError: (cause) =>
            mapAcpToAdapterError(PROVIDER, input.threadId, "session/set_model", cause),
        });
        const boundModelId = boundSelection.modelId;
        yield* applyAcpRequestedSessionMode({
          runtime: acp,
          runtimeMode: input.runtimeMode,
          interactionMode: undefined,
          mapError: (cause) =>
            mapAcpToAdapterError(PROVIDER, input.threadId, "session/set_mode", cause),
        });

        const now = yield* nowIso;
        const session: ProviderSession = {
          provider: PROVIDER,
          providerInstanceId: boundInstanceId,
          status: "ready",
          runtimeMode: input.runtimeMode,
          cwd,
          ...(boundModelId ? { model: resolveGrokAcpBaseModelId(boundModelId) } : {}),
          threadId: input.threadId,
          resumeCursor: {
            schemaVersion: GROK_RESUME_VERSION,
            sessionId: started.sessionId,
          },
          createdAt: now,
          updatedAt: now,
        };

        const queueChangedSignal = yield* Deferred.make<void>();
        const ctx: GrokSessionContext = {
          threadId: input.threadId,
          acpSessionId: started.sessionId,
          session,
          scope: sessionScope,
          acp,
          notificationFiber: undefined,
          pendingApprovals,
          pendingUserInputs,
          turns: [],
          lastPlanFingerprint: undefined,
          activeTurnId: undefined,
          interruptedTurnIds: new Set(),
          promptsInFlight: 0,
          pendingMessageDeliveries: new Map(),
          queuedPromptVersions: new Map(),
          queueRunningPromptId: undefined,
          confirmedQueuedPromotionIds: new Set(),
          failedQueuedPromptAdmissions: new Map(),
          pendingQueuedPromotionInterjections: new Set(),
          queueSnapshotSequence: 0,
          queueChangedSignal,
          currentModelId: boundModelId,
          currentEffort: boundSelection.reasoningEffort,
          interactionMode: undefined,
          lastDeliveredCollaborationInstructions: undefined,
          proposedPlanBlocks: makeProposedPlanBlockTracker(),
          reasoningAnnounced: false,
          sessionSetupResult: started.sessionSetupResult,
          stopped: false,
          stopCompletion: undefined,
          seenBackgroundTaskKeys: new Set(),
        };

        const nf = yield* Stream.runDrain(
          Stream.mapEffect(acp.getEvents(), (event) =>
            Effect.gen(function* () {
              if (event._tag === "EventStreamBarrier") {
                yield* Deferred.succeed(event.acknowledge, undefined);
                return;
              }
              // Stop publishes `ctx.stopped` before its bounded ACP close and
              // process teardown. Do not let notifications already buffered
              // on that transport resurrect output or tasks during the gap,
              // or let an obsolete context write into a replacement thread.
              // Barriers stay above this gate so teardown drains can finish.
              const liveContext = sessions.get(ctx.threadId);
              if (ctx.stopped || (liveContext !== undefined && liveContext !== ctx)) {
                return;
              }
              if (
                event._tag === "PlanUpdated" ||
                event._tag === "ToolCallUpdated" ||
                event._tag === "ContentDelta"
              ) {
                yield* logNative(ctx.threadId, "session/update", event.rawPayload);
              }

              if (event._tag === "ModeChanged") {
                return;
              }

              const notificationTurnId = resolveNotificationTurnId(ctx);
              if (
                notificationTurnId === undefined ||
                ctx.interruptedTurnIds.has(notificationTurnId)
              ) {
                return;
              }
              const stamp = yield* makeEventStamp();

              switch (event._tag) {
                case "AssistantItemStarted":
                  yield* offerRuntimeEvent(
                    makeAcpAssistantItemEvent({
                      stamp,
                      provider: PROVIDER,
                      threadId: ctx.threadId,
                      turnId: notificationTurnId,
                      itemId: event.itemId,
                      lifecycle: "item.started",
                    }),
                  );
                  return;
                case "AssistantItemCompleted":
                  yield* offerRuntimeEvent(
                    makeAcpAssistantItemEvent({
                      stamp,
                      provider: PROVIDER,
                      threadId: ctx.threadId,
                      turnId: notificationTurnId,
                      itemId: event.itemId,
                      lifecycle: "item.completed",
                    }),
                  );
                  return;
                case "PlanUpdated":
                  yield* emitPlanUpdate(
                    ctx,
                    notificationTurnId,
                    stamp,
                    event.payload,
                    event.rawPayload,
                    "session/update",
                  );
                  return;
                case "ToolCallUpdated":
                  yield* offerRuntimeEvent(
                    makeAcpToolCallEvent({
                      stamp,
                      provider: PROVIDER,
                      threadId: ctx.threadId,
                      turnId: notificationTurnId,
                      toolCall: event.toolCall,
                      rawPayload: event.rawPayload,
                    }),
                  );
                  return;
                case "UsageUpdated": {
                  const usage = grokTokenUsageFromUsageUpdate({
                    used: event.used,
                    size: event.size,
                  });
                  if (usage) {
                    yield* offerRuntimeEvent({
                      type: "thread.token-usage.updated",
                      ...stamp,
                      provider: PROVIDER,
                      threadId: ctx.threadId,
                      turnId: notificationTurnId,
                      ...(boundInstanceId ? { providerInstanceId: boundInstanceId } : {}),
                      payload: { usage },
                      raw: {
                        source: "acp.jsonrpc",
                        method: "session/update",
                        payload: event.rawPayload,
                      },
                    });
                  }
                  return;
                }
                case "ContentDelta":
                  yield* offerRuntimeEvent(
                    makeAcpContentDeltaEvent({
                      stamp,
                      provider: PROVIDER,
                      threadId: ctx.threadId,
                      turnId: notificationTurnId,
                      ...(event.itemId ? { itemId: event.itemId } : {}),
                      text: event.text,
                      streamKind: event.streamKind,
                      rawPayload: event.rawPayload,
                    }),
                  );
                  if (event.streamKind === "reasoning_text") {
                    if (!ctx.reasoningAnnounced) {
                      ctx.reasoningAnnounced = true;
                      yield* offerRuntimeEvent(
                        makeAcpReasoningItemEvent({
                          stamp: yield* makeEventStamp(),
                          provider: PROVIDER,
                          threadId: ctx.threadId,
                          turnId: notificationTurnId,
                          rawPayload: event.rawPayload,
                        }),
                      );
                    }
                    return;
                  }
                  for (const block of ctx.proposedPlanBlocks.append(event.text)) {
                    const proposedStamp = yield* makeEventStamp();
                    yield* offerRuntimeEvent({
                      type: "turn.proposed.completed",
                      ...proposedStamp,
                      provider: PROVIDER,
                      threadId: ctx.threadId,
                      turnId: notificationTurnId,
                      itemId: block.itemId,
                      payload: { planMarkdown: block.planMarkdown },
                      raw: {
                        source: "acp.jsonrpc",
                        method: "session/update",
                        payload: event.rawPayload,
                      },
                    });
                  }
                  return;
              }
            }),
          ),
        ).pipe(
          Effect.catch((cause) =>
            Effect.logError("Failed to process Grok runtime notification.", { cause }),
          ),
          // Session-scoped, not caller-scoped: startSession may run inside a
          // short-lived obligation executor fiber, and a child fork dies
          // with its parent — leaving the session deaf to notifications.
          Effect.forkIn(sessionScope),
        );

        ctx.notificationFiber = nf;
        sessions.set(input.threadId, ctx);
        sessionScopeTransferred = true;

        yield* offerRuntimeEvent({
          type: "session.started",
          ...(yield* makeEventStamp()),
          provider: PROVIDER,
          threadId: input.threadId,
          payload: { resume: started.initializeResult },
        });
        yield* offerRuntimeEvent({
          type: "session.state.changed",
          ...(yield* makeEventStamp()),
          provider: PROVIDER,
          threadId: input.threadId,
          payload: { state: "ready", reason: "Grok ACP session ready" },
        });
        yield* offerRuntimeEvent({
          type: "thread.started",
          ...(yield* makeEventStamp()),
          provider: PROVIDER,
          threadId: input.threadId,
          payload: { providerThreadId: started.sessionId },
        });
        yield* emitGrokAccountUsage(acp, input.threadId).pipe(Effect.forkIn(sessionScope));
        yield* emitGrokTokenUsage(acp, input.threadId, started.sessionId).pipe(
          Effect.forkIn(sessionScope),
        );

        return session;
      }).pipe(Effect.scoped),
    );

  return {
    startSession,
  };
}

export type GrokSessionStartup = ReturnType<typeof makeGrokSessionStartup>;
