/**
 * Turn preparation, host tools/ADE injection, native admission & live-steer
 * serialization, and post-acceptance bookkeeping for `ProviderService`.
 *
 * @module providerService/turnDispatch
 */
import { AGENT_CONTINUE_PROMPT, AGENT_CONTINUE_PROMPT_WITH_RULES } from "@t3tools/shared/agentMode";
import { automaticMessageChip } from "@t3tools/shared/automaticMessages";
import { buildSollaToolUpdatePrompt } from "@t3tools/shared/sollaToolUpdate";
import { ADE_BASELINE_INJECTION_CHARS, estimateTokensFromChars } from "@t3tools/shared/turnUsage";
import {
  EventId,
  isVibeReviewThreadId,
  ProviderSendTurnInput,
  type ProviderInstanceId,
  type ProviderTurnAdeInjection,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import { REVIEWER_POLICY } from "../../../vibe/reviewerPolicy.ts";
import { T3_BROWSER_CONTROL_POLICY } from "../../../browserControlPolicy.ts";
import { resolveAttachmentPath } from "../../../attachmentStore.ts";
import { ServerConfig } from "../../../config.ts";
import * as McpProviderSession from "../../../mcp/McpProviderSession.ts";
import {
  buildSollaProviderInitializationPrompt,
  mcpServerInstructionsForThread,
} from "../../../mcp/McpServerInstructions.ts";
import * as McpSessionRegistry from "../../../mcp/McpSessionRegistry.ts";
import {
  buildSollaToolMentionContext,
  computeAddedMcpTools,
  mcpToolsForThreadScope,
} from "../../../mcp/McpToolCatalog.ts";
import {
  providerTurnDuration,
  providerTurnMetricAttributes,
  providerTurnsTotal,
  withMetrics,
} from "../../../observability/Metrics.ts";
import { isProviderHandoffTurnInput } from "../../../orchestration/ProviderHandoff.ts";
import { VmAgentStore } from "../../../persistence/Services/VmAgents.ts";
import {
  type ProviderAdapterError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionNotFoundError,
} from "../../Errors.ts";
import * as SessionAgentContext from "../../sessionAgentContext.ts";
import { withPromotedChatContext } from "../../sideChatContext.ts";
import { withVmAgentRulesOverflowNotice } from "../../vmAgentContext.ts";
import { voiceNoteProviderInput } from "../../voiceNoteInput.ts";
import type { ProviderAdapterShape } from "../../Services/ProviderAdapter.ts";
import type * as ProviderService from "../../Services/ProviderService.ts";
import {
  addSollaIntroducedProvider,
  decodeInputOrValidationError,
  hasSollaIntroducedProvider,
  normalizeToolNamesList,
  readPersistedCwd,
  readSessionGeneration,
  readSideChatContextSent,
  readSollaInstructionHashForProvider,
  readSollaKnownToolsForProvider,
  sameToolNameList,
  sollaSystemPromptHash,
  toValidationError,
  withSollaInstructionHashForProvider,
  withSollaKnownToolsForProvider,
  type ProviderServiceMethod,
} from "./bindingHelpers.ts";
import type { ProviderServiceRuntime } from "./serviceRuntime.ts";
import type { ProviderSessionLifecycle } from "./sessionLifecycle.ts";

export function makeProviderTurnDispatch(
  runtime: ProviderServiceRuntime,
  lifecycle: ProviderSessionLifecycle,
) {
  const {
    analytics,
    registry,
    directory,
    sharedBackendPoolManager,
    resolveSharedBackendRoute,
    loadSharedBackendPreviousMessages,
    nowIso,
    withContextRecoveryLock,
    withLiveSteerLock,
    boundAgentRules,
    validateDeployAdmission,
    recordPendingTurnAnalytics,
    attachPendingTurnAnalyticsTurnId,
    clearPendingTurnAnalyticsIfCurrent,
    publishRuntimeEvent,
    requireBindingInstanceId,
    requireLiveSteerTarget,
    requireMatchingContextRecovery,
  } = runtime;
  const { recoverSessionForThread, resolveRoutableSession } = lifecycle;

  const sendTurn: ProviderServiceMethod<"sendTurn"> = Effect.fn("sendTurn")(
    function* (rawInput, sendOptions) {
      const parsed = yield* decodeInputOrValidationError({
        operation: "ProviderService.sendTurn",
        schema: ProviderSendTurnInput,
        payload: rawInput,
      });
      if (parsed.contextRecovery !== undefined && parsed.liveSteerTarget !== undefined) {
        return yield* toValidationError(
          "ProviderService.sendTurn",
          "A turn cannot be both a bounded context-recovery handoff and a live steer.",
        );
      }

      const liveSteerTarget = parsed.liveSteerTarget;
      // Steers always track native admission (the same-provider FIFO below
      // releases on it). Any other caller that asks for the boundary gets it
      // too, without waiting for adapters whose `sendTurn` resolves at turn end.
      const nativeDispatchStarted =
        liveSteerTarget === undefined && sendOptions?.onNativeDispatch === undefined
          ? undefined
          : yield* Deferred.make<void>();
      const acknowledgeNativeDispatch =
        nativeDispatchStarted === undefined
          ? undefined
          : Deferred.succeed(nativeDispatchStarted, undefined).pipe(
              Effect.flatMap((firstAcknowledgement) =>
                firstAcknowledgement ? (sendOptions?.onNativeDispatch ?? Effect.void) : Effect.void,
              ),
            );
      const send = Effect.gen(function* () {
        // A VM agent's thread gets its identity and collaborative-browser context
        // (mutually exclusive with side chat). VmAgentStore is optional: absent in
        // unit tests, where no thread is a VM agent anyway.
        const vmAgentIdentity =
          parsed.isSideChat === true
            ? null
            : yield* Option.match(yield* Effect.serviceOption(VmAgentStore), {
                onNone: () => Effect.succeed(null),
                onSome: (store) =>
                  store.getByThreadId(parsed.threadId).pipe(
                    Effect.map(Option.getOrNull),
                    Effect.orElseSucceed(() => null),
                  ),
              });

        const rulesOverflow = vmAgentIdentity
          ? yield* directory.getBinding(parsed.threadId).pipe(
              Effect.map((binding) =>
                Option.isSome(binding) ? readPersistedCwd(binding.value.runtimePayload) : undefined,
              ),
              Effect.orElseSucceed(() => undefined),
              Effect.flatMap(boundAgentRules),
            )
          : null;
        const hostConfig = yield* Effect.serviceOption(ServerConfig);
        const transcriptInput = voiceNoteProviderInput(
          parsed.input,
          parsed.attachments ?? [],
          Option.getOrUndefined(hostConfig)?.attachmentsDir,
        );
        const voiceInput = transcriptInput;
        // A promoted side chat keeps its provider session, and with it every
        // side-chat context that session was sent. Its first turn as a main
        // chat says the side-chat limits are gone; the binding flag is cleared
        // once that turn is accepted.
        const reviewer = isVibeReviewThreadId(parsed.threadId);
        const promotedFromSideChat =
          !reviewer &&
          parsed.isSideChat !== true &&
          (yield* directory.getBinding(parsed.threadId).pipe(
            Effect.map(
              (binding) =>
                Option.isSome(binding) && readSideChatContextSent(binding.value.runtimePayload),
            ),
            Effect.orElseSucceed(() => false),
          ));
        // The standing side-chat or agent context goes into the session's
        // instructions where the adapter supports it, and onto the message
        // otherwise; that choice waits for the route below.
        const sessionContext = reviewer
          ? null
          : SessionAgentContext.sessionAgentContextFor({
              isSideChat: parsed.isSideChat === true,
              vmAgentIdentity,
            });
        SessionAgentContext.setSessionAgentContext(parsed.threadId, sessionContext);
        const input = {
          ...parsed,
          input: withVmAgentRulesOverflowNotice(
            promotedFromSideChat ? withPromotedChatContext(voiceInput) : voiceInput,
            vmAgentIdentity ? rulesOverflow : null,
          ),
          attachments: (parsed.attachments ?? []).filter(
            (attachment) => attachment.type === "image",
          ),
        };
        if (!input.input && input.attachments.length === 0 && sessionContext === null) {
          return yield* toValidationError(
            "ProviderService.sendTurn",
            "Either input text or at least one attachment is required",
          );
        }
        yield* requireLiveSteerTarget(input);
        yield* requireMatchingContextRecovery(input);
        yield* Effect.annotateCurrentSpan({
          "provider.operation": "send-turn",
          "provider.thread_id": input.threadId,
          "provider.interaction_mode": input.interactionMode,
          "provider.attachment_count": input.attachments.length,
        });
        let metricProvider = "unknown";
        let metricModel = input.modelSelection?.model;
        return yield* Effect.gen(function* () {
          // Shared Backend turn dispatch: when `chatMode === "shared-backend"`
          // and this thread is eligible, submit directly to the pool manager
          // without launching a dedicated per-chat provider process.
          if (sharedBackendPoolManager !== undefined) {
            const currentBinding = Option.getOrUndefined(
              yield* directory.getBinding(input.threadId),
            );
            const candidateInstanceId =
              input.modelSelection?.instanceId ?? currentBinding?.providerInstanceId;
            if (candidateInstanceId !== undefined) {
              const instanceInfoOpt = yield* registry
                .getInstanceInfo(candidateInstanceId)
                .pipe(Effect.option);
              if (Option.isSome(instanceInfoOpt)) {
                const candidateDriver = instanceInfoOpt.value.driverKind;
                const persistedCwd = readPersistedCwd(currentBinding?.runtimePayload);
                // A pooled turn hands each image to the pool agent as the
                // server's saved copy, which the agent opens itself.
                const attachmentsDir = Option.getOrUndefined(hostConfig)?.attachmentsDir;
                const sharedAttachments = input.attachments.flatMap((attachment) => {
                  const path =
                    attachmentsDir === undefined
                      ? null
                      : resolveAttachmentPath({ attachmentsDir, attachment });
                  return path === null
                    ? []
                    : [{ name: attachment.name, mimeType: attachment.mimeType, path }];
                });
                const sharedRoute = yield* resolveSharedBackendRoute({
                  threadId: input.threadId,
                  instanceId: candidateInstanceId,
                  driverKind: candidateDriver,
                  runtimeMode: currentBinding?.runtimeMode ?? "full-access",
                  interactionMode: input.interactionMode,
                  modelSelection: input.modelSelection,
                  cwd: persistedCwd,
                  isSideChat: input.isSideChat,
                  hasAttachments: input.attachments.length > 0,
                  hasUnreadableAttachments: sharedAttachments.length < input.attachments.length,
                  isStandaloneSlashCommand: McpProviderSession.isStandaloneSlashCommandInput(
                    input.input,
                  ),
                  hasLiveSteerTarget: input.liveSteerTarget !== undefined,
                  hasPendingContextRecovery: input.contextRecovery !== undefined,
                });

                if (sharedRoute?.decision.eligible) {
                  metricProvider = candidateDriver;
                  metricModel = sharedRoute.effectiveModelSelection.model;
                  yield* sendOptions?.beforeNativeDispatch ?? Effect.void;
                  const admittedSessionGeneration =
                    readSessionGeneration(currentBinding?.runtimePayload) ?? null;
                  yield* Effect.sync(() =>
                    sendOptions?.onNativeDispatchRoute?.({
                      providerInstanceId: candidateInstanceId,
                      sessionGeneration: admittedSessionGeneration,
                      messageDeliveryReceipts: false,
                    }),
                  );
                  const previousMessages = yield* loadSharedBackendPreviousMessages({
                    threadId: input.threadId,
                    currentMessageId: input.messageId,
                    currentPrompt: input.input,
                  });
                  const submitted = yield* sharedBackendPoolManager
                    .submitTurn({
                      ...sharedRoute.routingInput,
                      prompt: input.input ?? "",
                      ...(previousMessages.length > 0 ? { previousMessages } : {}),
                      ...(sharedAttachments.length > 0 ? { attachments: sharedAttachments } : {}),
                      ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
                    })
                    .pipe(
                      Effect.mapError(
                        (cause) =>
                          new ProviderAdapterRequestError({
                            provider: candidateDriver,
                            method: "sharedBackend/submitTurn",
                            detail: cause.message,
                            cause,
                          }),
                      ),
                    );
                  if (acknowledgeNativeDispatch !== undefined) {
                    yield* acknowledgeNativeDispatch;
                  }
                  yield* directory
                    .upsert({
                      threadId: input.threadId,
                      provider: candidateDriver,
                      providerInstanceId: candidateInstanceId,
                      runtimeMode: sharedRoute.routingInput.runtimeMode,
                      status: "running",
                      // Never persist a shared pool session ID as resumeCursor.
                      resumeCursor: null,
                      runtimePayload: {
                        cwd: sharedRoute.routingInput.workingDirectory,
                        model: sharedRoute.effectiveModelSelection.model,
                        modelSelection: sharedRoute.effectiveModelSelection,
                        activeTurnId: submitted.turnId,
                        lastRuntimeEvent: "sharedBackend.submitTurn",
                        lastRuntimeEventAt: yield* nowIso,
                        sharedBackend: true,
                      },
                    })
                    .pipe(Effect.ignore);
                  yield* analytics
                    .record("provider.turn.sent", {
                      provider: candidateDriver,
                      model: sharedRoute.effectiveModelSelection.model,
                      interactionMode: input.interactionMode,
                      attachmentCount: input.attachments.length,
                      hasInput: typeof input.input === "string" && input.input.trim().length > 0,
                    })
                    .pipe(Effect.ignore);
                  return {
                    threadId: submitted.threadId,
                    turnId: submitted.turnId,
                  };
                } else if (yield* sharedBackendPoolManager.hasThread(input.threadId)) {
                  // A send that must run dedicated never stops a pooled turn
                  // still working: it waits for that turn to end. Stop and
                  // provider switches end the pooled turn before they send.
                  if (yield* sharedBackendPoolManager.hasActiveOrQueuedTurn(input.threadId)) {
                    return yield* toValidationError(
                      "ProviderService.sendTurn",
                      "This chat's turn is still running on a Shared Backend pool; the message waits for that turn to end.",
                    );
                  }
                  // Thread was previously on Shared Backend and is now ineligible
                  // (for example, chatMode switched back to "standard"): detach its
                  // idle virtual shared session and continue on a dedicated session.
                  yield* sharedBackendPoolManager.stopThread(input.threadId);
                }
              }
            }
          }

          const routed = yield* resolveRoutableSession({
            threadId: input.threadId,
            operation: "ProviderService.sendTurn",
            allowRecovery: input.liveSteerTarget === undefined,
            sourceMessageId: input.messageId ?? null,
          });
          const sendWithContextRecoveryCheck = Effect.fn("sendWithContextRecoveryCheck")(
            function* (route: {
              readonly adapter: ProviderAdapterShape<ProviderAdapterError>;
              readonly instanceId: ProviderInstanceId;
            }) {
              const { adapter, instanceId } = route;
              // Recovery can persist a handoff marker while resolving the route.
              // Re-read it immediately before every adapter attempt so the same
              // raw request cannot cross that newly-established boundary.
              yield* requireLiveSteerTarget(input);
              const acceptedPendingContextRecovery = yield* requireMatchingContextRecovery(input);
              const bindingBeforeNativeDispatch = Option.getOrUndefined(
                yield* directory.getBinding(input.threadId),
              );
              const bindingStatus = bindingBeforeNativeDispatch?.status;
              if (
                bindingBeforeNativeDispatch?.provider !== adapter.provider ||
                bindingBeforeNativeDispatch.providerInstanceId !== instanceId ||
                bindingStatus === undefined ||
                bindingStatus === "stopped" ||
                bindingStatus === "error"
              ) {
                return yield* new ProviderAdapterRequestError({
                  provider: adapter.provider,
                  method: input.liveSteerTarget === undefined ? "session/prompt" : "turn/steer",
                  detail: `Provider binding changed before native dispatch for thread '${input.threadId}'.`,
                });
              }
              // A SessionNotFound result is known not to have crossed the native
              // admission boundary. Recovery creates a new attempt, so rerun the
              // caller's atomic admission check immediately before that attempt.
              yield* sendOptions?.beforeNativeDispatch ?? Effect.void;
              const admittedSessionGeneration =
                readSessionGeneration(bindingBeforeNativeDispatch.runtimePayload) ?? null;
              yield* Effect.sync(() =>
                sendOptions?.onNativeDispatchRoute?.({
                  providerInstanceId: instanceId,
                  sessionGeneration: admittedSessionGeneration,
                  messageDeliveryReceipts: adapter.capabilities.messageDeliveryReceipts === true,
                }),
              );
              const nativeHostTools = adapter.capabilities.nativeHostTools === true;
              const routedInput =
                adapter.capabilities.agentModeRulesInSession !== true &&
                input.input?.endsWith(AGENT_CONTINUE_PROMPT)
                  ? `${input.input.slice(0, -AGENT_CONTINUE_PROMPT.length)}${AGENT_CONTINUE_PROMPT_WITH_RULES}`
                  : input.input;
              const contextInput = SessionAgentContext.withSessionAgentContextForRoute(
                routedInput,
                {
                  threadId: input.threadId,
                  context: sessionContext,
                  delivery: adapter.capabilities.sessionAgentContext,
                  vmAgentIdentity,
                  // Claude and Codex already hold the policy at session level.
                  includeBrowserPolicy: !nativeHostTools,
                },
              );
              // Runtimes that reach the tools natively never need the shell
              // client or the prompt-delivered initialization block: they
              // already receive MCP `initialize` instructions at session start.
              // Other runtimes receive the compact shell client on every turn
              // (none reports compaction) and receive Solla's full
              // initialization message once per fresh provider session so a
              // newly started or switched-to provider learns Solla's
              // capabilities and inspects tool schemas before calling them.
              const mcpSession = McpProviderSession.readMcpProviderSession(input.threadId);
              const alreadyIntroduced = hasSollaIntroducedProvider(
                bindingBeforeNativeDispatch.runtimePayload,
                instanceId,
              );
              const currentInstructionHash =
                mcpSession !== undefined
                  ? sollaSystemPromptHash(
                      mcpServerInstructionsForThread(input.threadId, instanceId),
                    )
                  : undefined;
              const deliveredInstructionHash = readSollaInstructionHashForProvider(
                bindingBeforeNativeDispatch.runtimePayload,
                instanceId,
              );
              const instructionsChanged =
                alreadyIntroduced &&
                currentInstructionHash !== undefined &&
                deliveredInstructionHash !== currentInstructionHash;
              const isStandaloneSlash =
                McpProviderSession.isStandaloneSlashCommandInput(contextInput);
              const hasUsableTextInput =
                contextInput !== undefined && contextInput.trim().length > 0 && !isStandaloneSlash;
              const shouldSendSollaInitialization =
                !nativeHostTools &&
                mcpSession !== undefined &&
                input.liveSteerTarget === undefined &&
                hasUsableTextInput &&
                (!alreadyIntroduced || instructionsChanged);
              const currentTools =
                mcpSession !== undefined
                  ? mcpToolsForThreadScope({
                      threadId: input.threadId,
                      capabilities:
                        mcpSession.capabilities ??
                        new Set(McpSessionRegistry.DEFAULT_MCP_CAPABILITIES),
                    })
                  : [];
              const currentToolNames = normalizeToolNamesList(
                currentTools.map((tool) => tool.name),
              );
              const knownToolNames = readSollaKnownToolsForProvider(
                bindingBeforeNativeDispatch.runtimePayload,
                instanceId,
              );
              const addedTools =
                knownToolNames !== undefined
                  ? computeAddedMcpTools(knownToolNames, currentTools)
                  : [];
              // Initial turns, provider/model handoffs, and context-recovery
              // resets start with a fresh full tool baseline instead of
              // repeating the whole catalog as a delta. Check `parsed.input`
              // before sendTurn wraps voice/promoted-chat/rules headers around
              // the serialized handoff envelope.
              const isHandoffOrFreshBaseline =
                acceptedPendingContextRecovery !== undefined ||
                shouldSendSollaInitialization ||
                isProviderHandoffTurnInput(parsed.input);
              const shouldSendSollaToolUpdate =
                mcpSession !== undefined &&
                input.liveSteerTarget === undefined &&
                hasUsableTextInput &&
                !isHandoffOrFreshBaseline &&
                addedTools.length > 0;
              const toolUpdatePrompt = shouldSendSollaToolUpdate
                ? buildSollaToolUpdatePrompt({
                    tools: addedTools.map((tool) => ({
                      name: tool.name,
                      summary: tool.summary,
                    })),
                    hasShellBridge:
                      !nativeHostTools && mcpSession.shellBridgeInstructions !== undefined,
                  })
                : undefined;
              const deliveredSollaToolUpdate: ProviderService.DeliveredSollaToolUpdate | undefined =
                toolUpdatePrompt !== undefined && toolUpdatePrompt.length > 0
                  ? {
                      toolNames: addedTools.map((tool) => tool.name),
                      prompt: toolUpdatePrompt,
                    }
                  : undefined;
              const contextAlreadyHasBrowserPolicy =
                contextInput?.includes(T3_BROWSER_CONTROL_POLICY) === true;
              const initializationPrompt = shouldSendSollaInitialization
                ? buildSollaProviderInitializationPrompt({
                    threadId: input.threadId,
                    providerInstanceId: instanceId,
                    hasShellBridge: mcpSession.shellBridgeInstructions !== undefined,
                    includeBrowserPolicy: !contextAlreadyHasBrowserPolicy,
                    reason: instructionsChanged ? "updated" : "initial",
                  })
                : undefined;
              const hostToolsBlock = nativeHostTools
                ? toolUpdatePrompt
                : [initializationPrompt, toolUpdatePrompt, mcpSession?.shellBridgeInstructions]
                    .filter((section): section is string => Boolean(section))
                    .join("\n\n") || undefined;
              const toolMentions = buildSollaToolMentionContext(input.input, currentTools);
              const augmentedInput = McpProviderSession.appendMcpShellBridgeInstructions(
                contextInput,
                [toolMentions, hostToolsBlock].filter(Boolean).join("\n\n") || undefined,
              );
              const shouldRecordSollaIntroduction =
                !alreadyIntroduced &&
                (shouldSendSollaInitialization || (nativeHostTools && mcpSession !== undefined));
              const shouldRecordSollaInstructionHash =
                currentInstructionHash !== undefined &&
                deliveredInstructionHash !== currentInstructionHash &&
                (shouldSendSollaInitialization || (nativeHostTools && mcpSession !== undefined));
              const shouldRecordSollaKnownTools =
                mcpSession !== undefined &&
                input.liveSteerTarget === undefined &&
                !isStandaloneSlash &&
                (shouldSendSollaToolUpdate ||
                  (knownToolNames === undefined &&
                    (nativeHostTools || shouldSendSollaInitialization || alreadyIntroduced)) ||
                  (knownToolNames !== undefined &&
                    (isHandoffOrFreshBaseline || addedTools.length === 0) &&
                    !sameToolNameList(knownToolNames, currentToolNames)));
              const nativeInput =
                reviewer && !augmentedInput?.includes(REVIEWER_POLICY)
                  ? {
                      ...input,
                      input: [augmentedInput, REVIEWER_POLICY].filter(Boolean).join("\n\n"),
                    }
                  : augmentedInput === input.input
                    ? input
                    : { ...input, input: augmentedInput };
              // What Solla added to the message, by block, so the cost of each
              // injection can be read from the trace and recorded with turn usage.
              const continueRulesChars = Math.max(
                0,
                (routedInput?.length ?? 0) - (input.input?.length ?? 0),
              );
              const agentContextChars = Math.max(
                0,
                (contextInput?.length ?? 0) - (routedInput?.length ?? 0),
              );
              const hostToolsChars = Math.max(
                0,
                (augmentedInput?.length ?? 0) - (contextInput?.length ?? 0),
              );
              const autoChip =
                input.messageId !== undefined || input.input !== undefined
                  ? automaticMessageChip({
                      id: input.messageId ?? "",
                      text: input.input ?? "",
                    })
                  : null;
              const automatedPromptChars =
                (autoChip !== null ? (input.input?.length ?? 0) : 0) + continueRulesChars;
              const sessionPoliciesTokens = estimateTokensFromChars(
                nativeHostTools || adapter.capabilities.agentModeRulesInSession === true
                  ? ADE_BASELINE_INJECTION_CHARS.sessionPolicies
                  : 0,
              );
              const agentAndSideChatContextTokens = estimateTokensFromChars(
                agentContextChars > 0
                  ? agentContextChars
                  : sessionContext !== null
                    ? sessionContext.text.length
                    : 0,
              );
              const hostToolsHintsTokens = estimateTokensFromChars(hostToolsChars);
              const automatedPromptsTokens = estimateTokensFromChars(automatedPromptChars);
              const adeInjection: ProviderTurnAdeInjection = {
                sessionPolicies: sessionPoliciesTokens,
                agentAndSideChatContext: agentAndSideChatContextTokens,
                hostToolsHints: hostToolsHintsTokens,
                automatedPrompts: automatedPromptsTokens,
                totalTokens:
                  sessionPoliciesTokens +
                  agentAndSideChatContextTokens +
                  hostToolsHintsTokens +
                  automatedPromptsTokens,
              };
              yield* Effect.annotateCurrentSpan({
                "provider.input.message_chars": input.input?.length ?? 0,
                "provider.input.continue_rules_chars": continueRulesChars,
                "provider.input.agent_context_chars": agentContextChars,
                "provider.input.host_tools_chars": hostToolsChars,
                "provider.input.ade_injection_tokens": adeInjection.totalTokens,
              });
              const pendingAnalyticsEntry = {
                adeInjection,
                ...(autoChip !== null ? { automatedKind: autoChip.kind } : {}),
              };
              const cwd = readPersistedCwd(bindingBeforeNativeDispatch.runtimePayload);
              const recovery = yield* runtime.processRecovery(
                input.threadId,
                adapter.capabilities.reusesExistingSession ? { cwd } : undefined,
              );
              yield* validateDeployAdmission(input.threadId, cwd);
              // Record before sendTurn so adapters that emit `turn.completed`
              // synchronously or before sendTurn resolves never drop ADE metrics.
              recordPendingTurnAnalytics(input.threadId, undefined, pendingAnalyticsEntry);
              const turn = yield* adapter
                .sendTurn(
                  recovery
                    ? {
                        ...nativeInput,
                        input: [nativeInput.input, recovery.text].filter(Boolean).join("\n\n"),
                      }
                    : nativeInput,
                  acknowledgeNativeDispatch === undefined
                    ? undefined
                    : { onNativeDispatch: acknowledgeNativeDispatch },
                )
                .pipe(
                  Effect.tapError(() =>
                    Effect.sync(() =>
                      clearPendingTurnAnalyticsIfCurrent(input.threadId, pendingAnalyticsEntry),
                    ),
                  ),
                );
              if (recovery) yield* recovery.acknowledge.pipe(Effect.ignore);
              attachPendingTurnAnalyticsTurnId(input.threadId, turn.turnId, pendingAnalyticsEntry);
              if (
                adapter.capabilities.messageDeliveryReceipts === true &&
                input.messageId !== undefined
              ) {
                // Receipt-capable adapters make successful sendTurn resolution
                // their native acceptance boundary. Publish the exact receipt
                // into ProviderService's canonical stream before returning so a
                // later registry rebuild cannot strand orchestration between an
                // adapter-local queue and durable projection. Adapter-emitted
                // copies are deduplicated by the exact route/message key above.
                yield* publishRuntimeEvent({
                  type: "message.delivered",
                  eventId: EventId.make(
                    `provider-service-delivered:${instanceId}:${input.threadId}:${input.messageId}`,
                  ),
                  provider: adapter.provider,
                  providerInstanceId: instanceId,
                  createdAt: yield* nowIso,
                  threadId: input.threadId,
                  turnId: turn.turnId,
                  payload: { messageId: input.messageId },
                  providerRefs: { providerTurnId: turn.turnId },
                });
              }
              return {
                acceptedPendingContextRecovery,
                shouldRecordSollaIntroduction,
                shouldRecordSollaInstructionHash,
                currentInstructionHash,
                shouldRecordSollaKnownTools,
                currentToolNames,
                deliveredSollaToolUpdate,
                bindingBeforeNativeDispatch: {
                  provider: adapter.provider,
                  providerInstanceId: instanceId,
                  status: bindingStatus,
                  sessionGeneration: readSessionGeneration(
                    bindingBeforeNativeDispatch.runtimePayload,
                  ),
                  runtimePayload: bindingBeforeNativeDispatch.runtimePayload,
                },
                route,
                turn,
              } as const;
            },
          );
          metricProvider = routed.adapter.provider;
          metricModel = input.modelSelection?.model;
          yield* Effect.annotateCurrentSpan({
            "provider.kind": routed.adapter.provider,
            ...(input.modelSelection?.model
              ? { "provider.model": input.modelSelection.model }
              : {}),
          });
          // A turn is the clearest sign a session is still alive. The MCP
          // credential is minted once at session start and cannot be rotated into
          // an already-spawned agent process, so we keep the existing token valid
          // rather than issuing a new one: sessions that go a long time between
          // browser tool calls used to lose the toolkit outright.
          yield* McpSessionRegistry.touchActiveMcpThread(input.threadId);
          const accepted = yield* sendWithContextRecoveryCheck({
            adapter: routed.adapter,
            instanceId: routed.instanceId,
          }).pipe(
            Effect.catchIf(
              (error): error is ProviderAdapterSessionNotFoundError =>
                input.liveSteerTarget === undefined &&
                error._tag === "ProviderAdapterSessionNotFoundError",
              () =>
                Effect.gen(function* () {
                  // After an app restart the adapter map is empty. Recovery may
                  // have just started a session that then vanished (instance
                  // rebuild, failed ACP resume), or hasSession raced a stop.
                  // Recreate once instead of failing the turn as unknown.
                  yield* Effect.logWarning("provider.sendTurn.session-missing; recovering", {
                    threadId: input.threadId,
                    provider: routed.adapter.provider,
                  });
                  const bindingOption = yield* directory.getBinding(input.threadId);
                  const binding = Option.getOrUndefined(bindingOption);
                  if (!binding) {
                    return yield* new ProviderAdapterSessionNotFoundError({
                      provider: routed.adapter.provider,
                      threadId: input.threadId,
                    });
                  }
                  const recovered = yield* recoverSessionForThread({
                    binding,
                    operation: "ProviderService.sendTurn",
                    sourceMessageId: input.messageId ?? null,
                  });
                  const recoveredInstanceId = yield* requireBindingInstanceId(
                    "ProviderService.sendTurn",
                    recovered.session,
                  );
                  return yield* sendWithContextRecoveryCheck({
                    adapter: recovered.adapter,
                    instanceId: recoveredInstanceId,
                  });
                }),
            ),
          );
          const {
            acceptedPendingContextRecovery,
            shouldRecordSollaIntroduction,
            shouldRecordSollaInstructionHash,
            currentInstructionHash,
            shouldRecordSollaKnownTools,
            currentToolNames,
            deliveredSollaToolUpdate,
            bindingBeforeNativeDispatch,
            route: acceptedRoute,
            turn,
          } = accepted;
          metricProvider = acceptedRoute.adapter.provider;
          // The adapter has accepted the message. Everything below is bookkeeping:
          // surfacing a persistence or telemetry failure to the caller would make
          // the delivery reactor requeue an already-accepted steer and send it a
          // second time. Log each failure independently and preserve the provider's
          // successful acceptance result.
          yield* directory
            .upsertIfCurrent(
              {
                threadId: input.threadId,
                provider: acceptedRoute.adapter.provider,
                providerInstanceId: acceptedRoute.instanceId,
                status: "running",
                ...(turn.resumeCursor !== undefined ? { resumeCursor: turn.resumeCursor } : {}),
                runtimePayload: {
                  // This turn runs on a dedicated session, so the thread is
                  // no longer on a shared pool.
                  sharedBackend: false,
                  ...(input.modelSelection !== undefined
                    ? { modelSelection: input.modelSelection }
                    : {}),
                  ...(acceptedPendingContextRecovery !== undefined
                    ? { pendingContextRecovery: null }
                    : {}),
                  ...(shouldRecordSollaIntroduction
                    ? {
                        sollaIntroducedProviders: addSollaIntroducedProvider(
                          bindingBeforeNativeDispatch.runtimePayload,
                          acceptedRoute.instanceId,
                        ),
                      }
                    : {}),
                  ...(shouldRecordSollaInstructionHash && currentInstructionHash !== undefined
                    ? {
                        sollaInstructionHashesByProvider: withSollaInstructionHashForProvider(
                          bindingBeforeNativeDispatch.runtimePayload,
                          acceptedRoute.instanceId,
                          currentInstructionHash,
                        ),
                      }
                    : {}),
                  ...(shouldRecordSollaKnownTools
                    ? {
                        sollaKnownToolsByProvider: withSollaKnownToolsForProvider(
                          bindingBeforeNativeDispatch.runtimePayload,
                          acceptedRoute.instanceId,
                          currentToolNames,
                        ),
                      }
                    : {}),
                  ...(input.isSideChat === true
                    ? { sideChatContextSent: true }
                    : promotedFromSideChat
                      ? { sideChatContextSent: null }
                      : {}),
                  activeTurnId: turn.turnId,
                  lastRuntimeEvent: "provider.sendTurn",
                  lastRuntimeEventAt: yield* nowIso,
                },
              },
              {
                provider: bindingBeforeNativeDispatch.provider,
                providerInstanceId: bindingBeforeNativeDispatch.providerInstanceId,
                status: bindingBeforeNativeDispatch.status,
                sessionGeneration: bindingBeforeNativeDispatch.sessionGeneration,
              },
            )
            .pipe(
              Effect.flatMap((updated) =>
                updated
                  ? Effect.void
                  : Effect.logWarning(
                      "provider.sendTurn.binding-update-skipped-after-lifecycle-change",
                      {
                        threadId: input.threadId,
                        provider: acceptedRoute.adapter.provider,
                        providerInstanceId: acceptedRoute.instanceId,
                      },
                    ),
              ),
              Effect.catchCause((cause) =>
                Effect.logWarning("provider.sendTurn.binding-update-failed-after-acceptance", {
                  threadId: input.threadId,
                  provider: acceptedRoute.adapter.provider,
                  cause: Cause.pretty(cause),
                }),
              ),
            );
          if (deliveredSollaToolUpdate !== undefined) {
            sendOptions?.onSollaToolUpdateDelivered?.(deliveredSollaToolUpdate);
          }
          yield* analytics
            .record("provider.turn.sent", {
              provider: acceptedRoute.adapter.provider,
              model: input.modelSelection?.model,
              interactionMode: input.interactionMode,
              attachmentCount: input.attachments.length,
              hasInput: typeof input.input === "string" && input.input.trim().length > 0,
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("provider.sendTurn.analytics-failed-after-acceptance", {
                  threadId: input.threadId,
                  provider: acceptedRoute.adapter.provider,
                  cause: Cause.pretty(cause),
                }),
              ),
            );
          return turn;
        }).pipe(
          withMetrics({
            counter: providerTurnsTotal,
            timer: providerTurnDuration,
            attributes: () =>
              providerTurnMetricAttributes({
                provider: metricProvider,
                model: metricModel,
                extra: {
                  operation: "send",
                },
              }),
          }),
        );
      });
      if (nativeDispatchStarted !== undefined && liveSteerTarget !== undefined) {
        const sendFiber = yield* withLiveSteerLock(
          parsed.threadId,
          liveSteerTarget.providerInstanceId,
          Effect.gen(function* () {
            const fiber = yield* send.pipe(Effect.forkChild({ startImmediately: true }));
            // Preserve same-provider FIFO only through native admission. The
            // full prompt response can remain pending while the next correction
            // enters that provider's same live turn.
            yield* Effect.raceFirst(
              Deferred.await(nativeDispatchStarted),
              Fiber.await(fiber).pipe(Effect.asVoid),
            );
            return fiber;
          }),
        );
        return yield* Fiber.join(sendFiber);
      }
      if (parsed.contextRecovery === undefined) {
        return yield* send;
      }
      const binding = Option.getOrUndefined(yield* directory.getBinding(parsed.threadId));
      const isCodexContextRecovery =
        binding?.provider === "codex" &&
        binding.providerInstanceId === parsed.contextRecovery.providerInstanceId;
      return yield* isCodexContextRecovery ? withContextRecoveryLock(parsed.threadId, send) : send;
    },
  );

  return {
    sendTurn,
  };
}

export type ProviderTurnDispatch = ReturnType<typeof makeProviderTurnDispatch>;
