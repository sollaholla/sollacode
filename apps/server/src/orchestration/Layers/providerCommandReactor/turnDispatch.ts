import { isSharedCursor } from "../../../provider/Layers/sharedConversationProtocol.ts";
import { getProviderOrchestrationCapabilities } from "../../../provider/providerCapabilities.ts";
import { providerTextOfMessages } from "../../messageSender.ts";
import { peekMessagesPermissionNotice } from "../../../messages/messagesPermissionNotices.ts";
import { isHeldMessageId, removedHeldMessageIds } from "@t3tools/shared/heldMessages";
import {
  type ChatAttachment,
  MessageId,
  ModelSelection,
  type OrchestrationThread,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ThreadId,
  type TurnId,
  type ProviderPendingContextRecovery,
  type ProviderLiveSteerTarget,
  isVibeThreadId,
} from "@t3tools/contracts";
import { withVibeWorkerQuestionGuidance } from "../../../vibe/vibePrompts.ts";
import { isTemporaryWorktreeBranch } from "@t3tools/shared/git";
import { providerDisplayLabel } from "@t3tools/shared/model";
import { providerDriverHasSollaMcpTools } from "@t3tools/shared/providerDrivers";
import {
  compactsBeforeNextMessage,
  latestIdleCompactionReading,
} from "@t3tools/shared/idleCompaction";
import {
  SETTINGS_UPDATE_MESSAGE_PREFIX,
  backendHandoffPrompt,
} from "@t3tools/shared/settingsPrompt";
import { buildVoiceTranscriptTurnInput } from "../../voiceTranscriptContext.ts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { resolveThreadWorkspaceCwd } from "../../../checkpointing/Utils.ts";
import { writeOversizedTurnInputSpill } from "../../oversizedTurnInputSpill.ts";
import { boundProviderTurnInput } from "../../providerInputBounding.ts";
import { ProviderAdapterRequestError } from "../../../provider/Errors.ts";
import { historyResetReminderBlock } from "../../../provider/contextRecovery.ts";
import { type ProviderServiceSendTurnOptions } from "../../../provider/Services/ProviderService.ts";
import {
  resolveSourceControlWriterModelSelection,
  resolveUtilityAiModelSelection,
} from "../../../serverSettings.ts";
import {
  buildOutgoingProviderHandoffContext,
  buildProviderHandoffSummary,
  buildProviderHandoffTurnInput,
  canOutgoingProviderGenerateHandoff,
  deriveProviderHandoffContinuity,
  isValidGeneratedProviderHandoffPrompt,
  type GeneratedProviderHandoff,
} from "../../ProviderHandoff.ts";
import {
  activeTurnMessageIdFromSourceTurnId,
  activeTurnWorkSourceId,
  isAgentAutoResumeMessageId,
  startupResumeSourceTurnId,
} from "../../agentModeContinuation.ts";
import {
  QUEUED_MESSAGE_REMOVED_REASON,
  STOPPED_BEFORE_SEND_REASON,
} from "../../../persistence/Services/ThreadWorkObligations.ts";
import {
  PROVIDER_MESSAGE_TEXT_SAMPLE_CHARS,
  type TurnStartRequestedPayload,
  toNonEmptyProviderInput,
  modelSelectionStatusDetail,
  providerErrorLabel,
  canReplaceThreadTitle,
  queuedPromotionCoveredMessageIds,
  buildGeneratedWorktreeBranchName,
  providerInteractionMode,
} from "../ProviderCommandReactor.logic.ts";
import type { ProviderCommandReactorBase } from "./reactorBase.ts";
import type { SessionLifecycle } from "./sessionLifecycle.ts";

/**
 * Which model a turn runs on when it does not name one itself.
 *
 * Settings and the bulk switch save a chat's assignment with
 * `thread.meta.update` and start nothing, so the chat's provider session can
 * still be on the account or model that assignment replaced. A turn that names
 * no model (a plain send, a released queued message) used to reuse that
 * session. On 2026-12-09 a side chat moved off a Claude account that was out
 * of usage kept running on that account, and two minutes later it paused for
 * usage. Such a turn now carries the saved assignment, exactly as if the person
 * had picked it in the composer, so the usual switch path applies: native
 * resume or a hand-off summary.
 */
export function savedAssignmentForTurn(input: {
  /** The newest assignment: the reactor's recorded choice, else the thread's. */
  readonly assigned: ModelSelection;
  /** The instance the chat's session runs on, or last ran on. */
  readonly currentInstanceId: string;
  /** The selection the live session was started with, when known. */
  readonly sessionSelection: ModelSelection | undefined;
}): ModelSelection | undefined {
  if (input.assigned.instanceId !== input.currentInstanceId) return input.assigned;
  if (input.sessionSelection !== undefined && !Equal.equals(input.sessionSelection, input.assigned))
    return input.assigned;
  return undefined;
}

export function makeTurnDispatch(
  base: ProviderCommandReactorBase,
  sessionLifecycle: SessionLifecycle,
) {
  const {
    crypto,
    orchestrationEngine,
    projectionSnapshotQuery,
    providerService,
    providerRegistry,
    threadWorkObligations,
    gitWorkflow,
    vcsStatusBroadcaster,
    textGeneration,
    serverSettingsService,
    resolveSharedSelection,
    fileSystem,
    filePath,
    serverConfig,
    serverCommandId,
    serverEventId,
    threadModelSelections,
    modelSelectionStillRequested,
    providerSessionModelSelections,
    appendQueuedTurnPromotionActivity,
    resolveProject,
    resolveThread,
    checkModelPolicy,
    sendPreparedTurn,
    getPersistedTurnStartContext,
  } = base;
  const { resumeCursorAcrossInstances, previousInstanceInfo, ensureSessionForThread } =
    sessionLifecycle;

  /**
   * Fit a turn's prompt inside the provider's per-turn ceiling.
   *
   * `ProviderSendTurnInput.input` caps at
   * `PROVIDER_SEND_TURN_MAX_INPUT_CHARS`, and an over-cap prompt used to
   * fail schema decoding inside `sendTurn` — which fails the turn. The
   * message stays in the thread, every retry re-fails it, and the thread
   * cannot move again: one pasted crash report was enough. The overflow is
   * spilled to a file the provider can open instead, and the prompt keeps
   * its head and tail plus a pointer to that file.
   */
  const boundProviderInputForTransport = Effect.fn("boundProviderInputForTransport")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly messageId?: MessageId;
      readonly text: string | undefined;
    }) {
      if (input.text === undefined || input.text.length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
        return input.text;
      }
      const fileStem =
        input.messageId === undefined
          ? `turn-${yield* crypto.randomUUIDv4}`
          : String(input.messageId);
      // Best effort: losing the spill costs the omitted middle, not the turn.
      const spillPath = yield* writeOversizedTurnInputSpill({
        stateDir: serverConfig.stateDir,
        threadId: input.threadId,
        fileStem,
        text: input.text,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, filePath),
        Effect.map((writtenPath): string | null => writtenPath),
        Effect.catchCause((cause) =>
          Effect.logWarning("provider.turn-input.spill-failed", {
            threadId: input.threadId,
            cause,
          }).pipe(Effect.as<string | null>(null)),
        ),
      );
      const bounded = boundProviderTurnInput({ text: input.text, spillPath });
      yield* Effect.logWarning("provider.turn-input.bounded", {
        threadId: input.threadId,
        messageId: input.messageId ?? null,
        originalChars: bounded.originalChars,
        omittedChars: bounded.omittedChars,
        spillPath,
      });
      return bounded.text;
    },
  );

  const buildSendTurnRequestForThread = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    /** Forwarded so the adapter can report when the provider consumes this prompt. */
    readonly messageId?: MessageId;
    readonly messageText: string;
    /**
     * What the provider reads for `messageText` when it differs: the same
     * text with a line naming the chat that sent it (`providerTextOf`).
     * `messageText` stays the stored text, for comparisons and prefixes.
     */
    readonly providerText?: string;
    readonly attachments?: ReadonlyArray<ChatAttachment>;
    readonly imageMessageIds?: ReadonlyArray<MessageId>;
    readonly modelSelection?: ModelSelection;
    readonly interactionMode?: "default" | "plan";
    /** Exact provider-native turn this input must join, or fail closed. */
    readonly liveSteerTarget?: ProviderLiveSteerTarget;
    /** Projected synthetic prompt to omit from a bounded recovery digest. */
    readonly historyMessageId?: MessageId;
    /** Earlier undelivered user messages carried into `messageText` for this turn. */
    readonly carriedMessageIds?: ReadonlyArray<MessageId>;
    readonly createdAt: string;
  }) {
    const thread = yield* resolveThread(input.threadId);
    if (!thread) {
      return yield* Effect.die(
        new Error(`Thread '${input.threadId}' was not found in read model.`),
      );
    }
    const activeSessionBeforeStart = yield* providerService
      .listSessions()
      .pipe(
        Effect.map((sessions) => sessions.find((session) => session.threadId === input.threadId)),
      );
    const currentInstanceId =
      activeSessionBeforeStart?.providerInstanceId ??
      thread.session?.providerInstanceId ??
      thread.modelSelection.instanceId;
    const assigned =
      input.modelSelection ?? threadModelSelections.get(input.threadId) ?? thread.modelSelection;
    const sessionSelection = providerSessionModelSelections.get(thread.id)?.selection;
    const shared =
      input.liveSteerTarget === undefined
        ? yield* resolveSharedSelection(assigned.instanceId)
        : undefined;
    const modelSelection =
      shared ??
      input.modelSelection ??
      (input.liveSteerTarget === undefined
        ? savedAssignmentForTurn({
            assigned,
            currentInstanceId,
            sessionSelection,
          })
        : undefined);
    yield* checkModelPolicy(
      input.threadId,
      modelSelection ?? sessionSelection ?? thread.modelSelection,
    );
    const requestedInstanceId = modelSelection?.instanceId;
    const instanceChanged =
      requestedInstanceId !== undefined && requestedInstanceId !== currentInstanceId;
    const modelChangedOnSameInstance =
      modelSelection !== undefined &&
      !instanceChanged &&
      modelSelection.model !== (activeSessionBeforeStart?.model ?? thread.modelSelection.model);
    const sessionModelSwitchBeforeStart =
      activeSessionBeforeStart === undefined
        ? "in-session"
        : (yield* providerService.getCapabilities(currentInstanceId)).sessionModelSwitch;
    const shouldHandoffForModelRestart =
      modelChangedOnSameInstance && sessionModelSwitchBeforeStart === "unsupported";
    let cachedBoundedHistoryMessages:
      | ReadonlyArray<OrchestrationThread["messages"][number]>
      | undefined;
    const resolveBoundedHistoryMessages = Effect.fnUntraced(function* () {
      if (cachedBoundedHistoryMessages !== undefined) {
        return cachedBoundedHistoryMessages;
      }
      const excludedMessageIds = new Set<string>();
      if (input.historyMessageId !== undefined) {
        excludedMessageIds.add(String(input.historyMessageId));
      }
      if (input.messageId !== undefined) {
        excludedMessageIds.add(String(input.messageId));
      }
      for (const carriedId of input.carriedMessageIds ?? []) {
        excludedMessageIds.add(String(carriedId));
      }
      const removedIds = removedHeldMessageIds(thread.activities ?? []);
      const deliveredIds = new Set(queuedPromotionCoveredMessageIds(thread.activities ?? []));
      for (const activity of thread.activities ?? []) {
        if (activity.kind !== "message.delivered") continue;
        const deliveredId = (activity.payload as Record<string, unknown> | null)?.messageId;
        if (typeof deliveredId === "string") {
          deliveredIds.add(deliveredId);
        }
      }
      // Exclude still-queued / stopped / removed user sends so a fresh handoff
      // digest for an earlier message never silently leaks a later queued
      // follow-up into history (which would cause the agent to answer both and
      // emit AGENT_STOP while leaving the follow-up's delivery obligation open).
      const undeliveredQueuedIds = new Set<string>();
      const recordUndeliveredRow = (row: {
        readonly sourceTurnId: TurnId;
        readonly state: string;
        readonly blockedReason: string | null;
      }) => {
        const queuedMessageId = activeTurnMessageIdFromSourceTurnId(row.sourceTurnId);
        if (queuedMessageId === null) return;
        const key = String(queuedMessageId);
        if (
          row.state === "cancelled" &&
          (row.blockedReason === STOPPED_BEFORE_SEND_REASON ||
            row.blockedReason === QUEUED_MESSAGE_REMOVED_REASON)
        ) {
          undeliveredQueuedIds.add(key);
          return;
        }
        if (
          (row.state === "pending" ||
            row.state === "sleeping" ||
            row.state === "claimed" ||
            row.state === "executing") &&
          !deliveredIds.has(key)
        ) {
          undeliveredQueuedIds.add(key);
        }
      };
      if (threadWorkObligations.listUndeliveredUserDeliveries) {
        const rows = yield* threadWorkObligations
          .listUndeliveredUserDeliveries({ threadId: thread.id })
          .pipe(Effect.orElseSucceed(() => []));
        for (const row of rows) {
          recordUndeliveredRow(row);
        }
      } else {
        const anchorMessageId = input.historyMessageId ?? input.messageId;
        const anchorIndex =
          anchorMessageId === undefined
            ? -1
            : thread.messages.findIndex((message) => message.id === anchorMessageId);
        if (anchorIndex !== -1) {
          for (let index = anchorIndex + 1; index < thread.messages.length; index += 1) {
            const candidate = thread.messages[index];
            if (candidate === undefined || candidate.role !== "user") continue;
            const owner = yield* threadWorkObligations
              .getByKey({
                threadId: thread.id,
                sourceTurnId: activeTurnWorkSourceId(candidate.id),
                kind: "active-turn-recovery",
              })
              .pipe(Effect.orElseSucceed(() => Option.none()));
            if (Option.isSome(owner)) {
              recordUndeliveredRow(owner.value);
            }
          }
        }
      }
      const lastMessage = thread.messages.at(-1);
      cachedBoundedHistoryMessages = thread.messages.filter((message, index) => {
        const key = String(message.id);
        if (excludedMessageIds.has(key)) return false;
        if (undeliveredQueuedIds.has(key)) return false;
        if (message.queueState === "removed" || removedIds.has(key)) return false;
        if (isHeldMessageId(message.id) && message.queueState === "queued") return false;
        if (isAgentAutoResumeMessageId(key)) return false;
        if (
          message.role === "user" &&
          startupResumeSourceTurnId({ threadId: thread.id, messageId: message.id }) !== null
        ) {
          return false;
        }
        return !(
          index === thread.messages.length - 1 &&
          lastMessage?.role === "user" &&
          lastMessage.text === input.messageText &&
          lastMessage.createdAt === input.createdAt
        );
      });
      return cachedBoundedHistoryMessages;
    });
    const settingsUpdateRequested = input.messageText.startsWith(SETTINGS_UPDATE_MESSAGE_PREFIX);
    if (
      settingsUpdateRequested &&
      thread.session?.status === "running" &&
      thread.session.activeTurnId !== null &&
      (requestedInstanceId === undefined || requestedInstanceId === currentInstanceId)
    ) {
      // Applying effort/mode/access changes is an immediate control action.
      // Stop the in-flight turn first so the update is not merely queued
      // behind work that is still using the previous settings.
      yield* providerService.interruptTurn({
        threadId: input.threadId,
        turnId: thread.session.activeTurnId,
      });
    }
    const messagesPermissionNotice = peekMessagesPermissionNotice(input.threadId);
    const baseRequestText = backendHandoffPrompt(input.providerText ?? input.messageText);
    const requestText =
      messagesPermissionNotice === null
        ? baseRequestText
        : `${messagesPermissionNotice}\n\n${baseRequestText}`;
    let providerInput = requestText;
    const continuesNativeSession =
      requestedInstanceId !== undefined &&
      instanceChanged &&
      (yield* resumeCursorAcrossInstances(input.threadId, requestedInstanceId)) !== undefined;
    const wasShared = isSharedCursor(
      activeSessionBeforeStart?.resumeCursor ??
        (!activeSessionBeforeStart && !shared && thread.session
          ? (yield* base.providerSessionDirectory.getBinding(input.threadId).pipe(
              Effect.map(Option.getOrUndefined),
              Effect.orElseSucceed(() => undefined),
            ))?.resumeCursor
          : undefined),
    );
    const recoverConversation =
      !input.liveSteerTarget &&
      (wasShared !== !!shared ||
        (!!shared &&
          (instanceChanged ||
            modelChangedOnSameInstance ||
            settingsUpdateRequested ||
            (sessionSelection !== undefined && !Equal.equals(sessionSelection, shared)))));
    if (
      (instanceChanged && !continuesNativeSession) ||
      shouldHandoffForModelRestart ||
      (recoverConversation && thread.messages.length > 1)
    ) {
      const requestedModelSelection = modelSelection ?? assigned;
      if (requestedModelSelection === undefined) {
        return yield* Effect.die(
          new Error("Provider switch was requested without a model selection."),
        );
      }
      const desiredInfo = yield* providerService.getInstanceInfo(
        requestedInstanceId ?? currentInstanceId,
      );
      const currentInfo = yield* previousInstanceInfo(
        currentInstanceId,
        thread.session?.providerName,
        desiredInfo.driverKind,
      );
      const historyMessages = yield* resolveBoundedHistoryMessages();
      const handoffReason = instanceChanged ? "manual_provider_switch" : "manual_model_switch";
      const rememberedOutgoingSelection = sessionSelection;
      const outgoingModel =
        activeSessionBeforeStart?.providerInstanceId === currentInstanceId &&
        activeSessionBeforeStart.model !== undefined
          ? activeSessionBeforeStart.model
          : rememberedOutgoingSelection?.instanceId === currentInstanceId
            ? rememberedOutgoingSelection.model
            : thread.modelSelection.instanceId === currentInstanceId
              ? thread.modelSelection.model
              : "";
      // Omit chat-turn options (e.g. xhigh reasoning) so the one-shot handoff
      // stays fast within its 45s budget and never carries stale prior-model options.
      const outgoingModelSelection: ModelSelection | null =
        outgoingModel.trim().length > 0
          ? { instanceId: currentInstanceId, model: outgoingModel }
          : null;
      const [providers, outgoingCapabilities, project, now] = yield* Effect.all([
        providerRegistry.getProviders,
        providerService
          .getCapabilities(currentInstanceId)
          .pipe(Effect.orElseSucceed(() => undefined)),
        resolveProject(thread.projectId),
        DateTime.now,
      ]);
      const outgoingProvider = providers.find((entry) => entry.instanceId === currentInstanceId);
      const outgoingSessionLastError =
        (activeSessionBeforeStart?.providerInstanceId === currentInstanceId
          ? activeSessionBeforeStart.lastError
          : undefined) ??
        (thread.session?.providerInstanceId === undefined ||
        thread.session.providerInstanceId === currentInstanceId
          ? thread.session?.lastError
          : undefined);
      const handoffEligibility = canOutgoingProviderGenerateHandoff({
        provider: outgoingProvider,
        capabilities: outgoingCapabilities,
        outgoingModel,
        messages: historyMessages,
        sessionLastError: outgoingSessionLastError,
        nowEpochMs: DateTime.toEpochMillis(now),
      });
      let generatedHandoff: GeneratedProviderHandoff | null = null;
      if (shared || wasShared || !handoffEligibility.eligible || outgoingModelSelection === null) {
        yield* Effect.logDebug("provider.handoff.generation-skipped", {
          threadId: thread.id,
          fromInstanceId: currentInstanceId,
          reason: handoffEligibility.eligible ? "missing_model" : handoffEligibility.reason,
        });
      } else {
        const handoffContext = buildOutgoingProviderHandoffContext({
          messages: historyMessages,
          activities: thread.activities,
          checkpoints: thread.checkpoints,
          proposedPlans: thread.proposedPlans,
        });
        const effectiveCwd =
          resolveThreadWorkspaceCwd({
            thread,
            projects: project ? [project] : [],
          }) ?? serverConfig.cwd;
        const generated = yield* textGeneration
          .generateProviderHandoff({
            cwd: effectiveCwd,
            threadTitle: thread.title,
            branch: thread.branch,
            interactionMode: thread.interactionMode,
            runtimeMode: thread.runtimeMode,
            fromProvider: String(currentInfo.driverKind),
            fromModel: outgoingModel,
            toProvider: String(desiredInfo.driverKind),
            toModel: requestedModelSelection.model,
            reason: handoffReason,
            threadHistoryToolAvailable: providerDriverHasSollaMcpTools(desiredInfo.driverKind),
            earlierRequests: handoffContext.earlierRequests,
            recentTranscript: handoffContext.recentTranscript,
            currentPlanSteps: handoffContext.currentPlanSteps,
            ...(handoffContext.proposedPlanMarkdown !== undefined
              ? { proposedPlanMarkdown: handoffContext.proposedPlanMarkdown }
              : {}),
            workEvidence: handoffContext.workEvidence,
            incomingRequest: settingsUpdateRequested ? "" : baseRequestText,
            modelSelection: outgoingModelSelection,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logWarning("provider.handoff.generation-failed", {
                    threadId: thread.id,
                    fromInstanceId: currentInstanceId,
                    fromModel: outgoingModel,
                    toInstanceId: requestedInstanceId ?? currentInstanceId,
                    cause: Cause.pretty(cause),
                  }).pipe(Effect.as(null)),
            ),
          );
        if (generated !== null && isValidGeneratedProviderHandoffPrompt(generated.handoffPrompt)) {
          generatedHandoff = {
            prompt: generated.handoffPrompt,
            authoredByModel: outgoingModel,
          };
          yield* Effect.logInfo("provider.handoff.generated", {
            threadId: thread.id,
            fromInstanceId: currentInstanceId,
            fromModel: outgoingModel,
            toInstanceId: requestedInstanceId ?? currentInstanceId,
            promptChars: generatedHandoff.prompt.length,
          });
        } else if (generated !== null) {
          yield* Effect.logWarning("provider.handoff.generation-invalid", {
            threadId: thread.id,
            fromInstanceId: currentInstanceId,
            fromModel: outgoingModel,
            toInstanceId: requestedInstanceId ?? currentInstanceId,
          });
        }
      }
      const summary = buildProviderHandoffSummary({
        threadId: thread.id,
        threadTitle: thread.title,
        messages: historyMessages,
        from: {
          instanceId: currentInstanceId,
          driver: currentInfo.driverKind,
        },
        to: {
          instanceId: requestedInstanceId ?? currentInstanceId,
          driver: desiredInfo.driverKind,
          modelSelection: requestedModelSelection,
        },
        reason: handoffReason,
        generatedAt: input.createdAt,
        immediateRequirement: settingsUpdateRequested
          ? deriveProviderHandoffContinuity(historyMessages).immediateRequirement
          : input.messageText,
        inProgressWork: deriveProviderHandoffContinuity(historyMessages).inProgressWork,
        ...(generatedHandoff !== null ? { generatedHandoff } : {}),
      });
      providerInput = buildProviderHandoffTurnInput({
        summary,
        currentRequest: requestText,
      });
    } else {
      // Orchestrator thread only: fold spoken conversation the provider has
      // never seen into this prompt. Skipped on provider and model-session
      // handoffs — the digest above already carries the full projected
      // history, voice rows included.
      const voiceInput = buildVoiceTranscriptTurnInput({
        threadId: input.threadId,
        messages: thread.messages,
        outgoingMessageId: input.messageId,
        outgoingText: input.messageText,
        nowMs: Date.parse(input.createdAt),
      });
      if (voiceInput !== null) {
        providerInput = voiceInput;
      }
    }
    // The running session is the steer target. Re-entering session setup here
    // can queue this input behind the very thread/resume it is meant to
    // preempt (or start a duplicate resume in parallel). ProviderService
    // performs the final live-session check at the adapter boundary.
    const ensuredSession = input.liveSteerTarget
      ? {
          threadId: input.threadId,
          pendingContextRecovery: activeSessionBeforeStart?.pendingContextRecovery,
        }
      : yield* ensureSessionForThread(input.threadId, input.createdAt, {
          ...(modelSelection !== undefined ? { modelSelection } : {}),
          assigned,
          pendingTurnStart: true,
          recoverResumeTimeout: true,
        });
    const pendingContextRecovery: ProviderPendingContextRecovery | undefined =
      ensuredSession.pendingContextRecovery;
    if (pendingContextRecovery !== undefined && input.liveSteerTarget === undefined) {
      const effectiveModelSelection = modelSelection ?? thread.modelSelection;
      const desiredInfo = yield* providerService.getInstanceInfo(
        effectiveModelSelection.instanceId,
      );
      const currentInfo = yield* previousInstanceInfo(
        currentInstanceId,
        thread.session?.providerName,
        desiredInfo.driverKind,
      );
      const historyMessages = yield* resolveBoundedHistoryMessages();
      const continuity = deriveProviderHandoffContinuity(historyMessages);
      const summary = buildProviderHandoffSummary({
        threadId: thread.id,
        threadTitle: thread.title,
        messages: historyMessages,
        from: {
          instanceId: currentInstanceId,
          driver: currentInfo.driverKind,
        },
        to: {
          instanceId: effectiveModelSelection.instanceId,
          driver: desiredInfo.driverKind,
          modelSelection: effectiveModelSelection,
        },
        reason: "native_resume_timeout_recovery",
        generatedAt: input.createdAt,
        immediateRequirement: continuity.immediateRequirement,
        inProgressWork: continuity.inProgressWork,
      });
      providerInput = buildProviderHandoffTurnInput({
        summary,
        // A reset with a named cause tells the fresh session what ended the
        // last one, or it repeats the same step and resets again.
        currentRequest:
          pendingContextRecovery.reason !== undefined
            ? `${historyResetReminderBlock(pendingContextRecovery.reason)}\n\n${requestText}`
            : requestText,
      });
    }
    if (input.modelSelection !== undefined) {
      threadModelSelections.set(input.threadId, assigned);
    }
    const {
      askFewerQuestionsEnabled,
      autoCompactionThresholdPercentage,
      claudeTokenOptimizerEnabled,
      claudeIdleCompaction,
      claudeIdleCompactionKeptThreadIds,
    } = yield* serverSettingsService.getSettings;
    const normalizedInput = yield* boundProviderInputForTransport({
      threadId: input.threadId,
      ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
      text: toNonEmptyProviderInput(
        withVibeWorkerQuestionGuidance(providerInput, thread, askFewerQuestionsEnabled),
      ),
    });
    // The settings continuation has no attachments of its own. Restore
    // the recent image references with the original message ID.
    const imageSource =
      shared && recoverConversation && settingsUpdateRequested && !input.attachments?.length
        ? (yield* resolveBoundedHistoryMessages())
            .slice(-12)
            .findLast(
              (message) =>
                message.role === "user" &&
                message.attachments?.some((file) => file.type === "image"),
            )
        : undefined;
    const normalizedAttachments =
      imageSource?.attachments?.filter((file) => file.type === "image") ?? input.attachments ?? [];
    const imageMessageIds = imageSource
      ? normalizedAttachments.map(() => imageSource.id)
      : input.imageMessageIds;
    const activeSession = input.liveSteerTarget
      ? activeSessionBeforeStart
      : yield* providerService
          .listSessions()
          .pipe(
            Effect.map((sessions) =>
              sessions.find((session) => session.threadId === input.threadId),
            ),
          );
    const sessionModelSwitch =
      activeSession === undefined
        ? "in-session"
        : activeSession.providerInstanceId === undefined
          ? yield* new ProviderAdapterRequestError({
              provider: providerErrorLabel(activeSession.provider),
              method: "thread.turn.start",
              detail: `Active provider session '${activeSession.threadId}' is missing a provider instance id.`,
            })
          : (yield* providerService.getCapabilities(activeSession.providerInstanceId))
              .sessionModelSwitch;
    const requestedModelSelection =
      modelSelection ?? (input.liveSteerTarget ? sessionSelection : undefined) ?? assigned;
    const modelForTurn =
      sessionModelSwitch === "unsupported" && modelSelection === undefined
        ? activeSession?.model !== undefined
          ? {
              ...requestedModelSelection,
              model: activeSession.model,
            }
          : requestedModelSelection
        : modelSelection;
    // A large Claude history whose prompt cache has lapsed is compacted
    // before this message goes in, whoever sent it: a person coming back,
    // another chat, or a scheduled task. Never for a steer, and never when
    // the session is about to start fresh from a digest anyway.
    const idleReading = latestIdleCompactionReading(thread.activities);
    const compactBeforeSend =
      input.liveSteerTarget === undefined &&
      pendingContextRecovery === undefined &&
      !instanceChanged &&
      !shared &&
      !shouldHandoffForModelRestart &&
      compactsBeforeNextMessage({
        driver: yield* providerService.getInstanceInfo(currentInstanceId).pipe(
          Effect.map((info) => String(info.driverKind)),
          Effect.orElseSucceed(() => undefined),
        ),
        mode: claudeIdleCompaction,
        exempt: claudeIdleCompactionKeptThreadIds.includes(String(input.threadId)),
        reading: idleReading,
        nowMs: DateTime.toEpochMillis(yield* DateTime.now),
      });
    if (compactBeforeSend) {
      yield* Effect.logInfo("provider.idle-compaction.before-send", {
        threadId: input.threadId,
        usedTokens: idleReading?.usedTokens ?? null,
        readingAt:
          idleReading !== null ? DateTime.formatIso(DateTime.makeUnsafe(idleReading.atMs)) : null,
      });
    }

    const request = {
      threadId: input.threadId,
      ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
      ...(normalizedInput ? { input: normalizedInput } : {}),
      ...(normalizedAttachments.length > 0 ? { attachments: normalizedAttachments } : {}),
      ...((shared || wasShared) && imageMessageIds?.length ? { imageMessageIds } : {}),
      ...(modelForTurn !== undefined ? { modelSelection: modelForTurn } : {}),
      ...(input.interactionMode !== undefined ? { interactionMode: input.interactionMode } : {}),
      ...(input.liveSteerTarget !== undefined ? { liveSteerTarget: input.liveSteerTarget } : {}),
      ...(pendingContextRecovery !== undefined && input.liveSteerTarget === undefined
        ? { contextRecovery: pendingContextRecovery }
        : {}),
      ...(thread.isSideChat === true ? { isSideChat: true } : {}),
      autoCompactionThresholdPercentage,
      tokenOptimizerEnabled: claudeTokenOptimizerEnabled,
      ...(compactBeforeSend ? { compactBeforeSend: true } : {}),
      // What was written, without the context Solla wraps around it further
      // down. Bounded: it is only read to judge the message.
      messageText: input.messageText.slice(0, PROVIDER_MESSAGE_TEXT_SAMPLE_CHARS),
    };
    return { request, assigned, shared, source: input };
  });

  const sendTurnWithModelPolicy = Effect.fn("sendTurnWithModelPolicy")(function* (
    initial: Effect.Success<ReturnType<typeof buildSendTurnRequestForThread>>,
    options?: ProviderServiceSendTurnOptions,
  ) {
    let prepared = initial;
    while (true) {
      const { request, assigned, shared } = prepared;
      let waited = false;
      let stale: ProviderAdapterRequestError | undefined;
      const result = yield* sendPreparedTurn(request, {
        ...options,
        onCapacityWait: (status) =>
          Effect.sync(() => {
            if (status !== null) waited = true;
          }).pipe(Effect.andThen(options?.onCapacityWait?.(status) ?? Effect.void)),
        beforeNativeDispatch: Effect.gen(function* () {
          if (waited) {
            const latest = yield* resolveSharedSelection(assigned.instanceId).pipe(Effect.result);
            if (latest._tag === "Failure") {
              return yield* new ProviderAdapterRequestError({
                provider: assigned.instanceId,
                method: "shared.settings",
                detail: "Could not verify the queued provider settings.",
              });
            }
            if (!Equal.equals(latest.success, shared)) {
              stale = new ProviderAdapterRequestError({
                provider: assigned.instanceId,
                method: "shared.settings",
                detail: "Shared settings changed during the queue wait.",
              });
              return yield* stale;
            }
          }
          yield* options?.beforeNativeDispatch ?? Effect.void;
        }),
      }).pipe(Effect.result);
      if (result._tag === "Success") {
        const turn = result.success;
        if (shared) yield* base.reportSharedTurn(request.threadId, turn.turnId, "active");
        return { ...turn, selection: request.modelSelection };
      }
      // Only our own pre-dispatch refusal is safe to retry. Never replay a
      // request after the provider might have received it.
      if (!stale || result.failure !== stale) return yield* Effect.fail(result.failure);
      prepared = yield* buildSendTurnRequestForThread(initial.source);
    }
  });

  const maybeGenerateAndRenameWorktreeBranchForFirstTurn = Effect.fn(
    "maybeGenerateAndRenameWorktreeBranchForFirstTurn",
  )(function* (input: {
    readonly threadId: ThreadId;
    readonly branch: string | null;
    readonly worktreePath: string | null;
    readonly messageText: string;
    readonly attachments?: ReadonlyArray<ChatAttachment>;
  }) {
    if (!input.branch || !input.worktreePath) {
      return;
    }
    if (!isTemporaryWorktreeBranch(input.branch)) {
      return;
    }

    const oldBranch = input.branch;
    const cwd = input.worktreePath;
    const attachments = input.attachments ?? [];
    yield* Effect.gen(function* () {
      const settings = yield* serverSettingsService.getSettings;
      if (settings.chatMode === "shared-backend") return;
      const modelSelection =
        settings.sourceControlWriterModelSelection === null
          ? resolveUtilityAiModelSelection(settings)
          : resolveSourceControlWriterModelSelection(
              settings,
              yield* providerRegistry.getProviders,
            );

      const generated = yield* textGeneration.generateBranchName({
        cwd,
        message: input.messageText,
        ...(attachments.length > 0 ? { attachments } : {}),
        modelSelection,
      });
      if (!generated) return;

      const targetBranch = buildGeneratedWorktreeBranchName(generated.branch);
      if (targetBranch === oldBranch) return;

      const renamed = yield* gitWorkflow.renameBranch({
        cwd,
        oldBranch,
        newBranch: targetBranch,
      });
      yield* orchestrationEngine.dispatch({
        type: "thread.meta.update",
        commandId: yield* serverCommandId("worktree-branch-rename"),
        threadId: input.threadId,
        branch: renamed.branch,
        worktreePath: cwd,
      });
      yield* vcsStatusBroadcaster.refreshStatus(cwd).pipe(Effect.ignoreCause({ log: true }));
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("provider command reactor failed to generate or rename worktree branch", {
          threadId: input.threadId,
          cwd,
          oldBranch,
          cause: Cause.pretty(cause),
        }),
      ),
    );
  });

  const maybeGenerateThreadTitleForFirstTurn = Effect.fn("maybeGenerateThreadTitleForFirstTurn")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly cwd: string;
      readonly messageText: string;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
      readonly titleSeed?: string;
    }) {
      const attachments = input.attachments ?? [];
      if (isVibeThreadId(input.threadId)) return;
      yield* Effect.gen(function* () {
        const settings = yield* serverSettingsService.getSettings;
        if (settings.chatMode === "shared-backend") return;
        const modelSelection = resolveUtilityAiModelSelection(settings);

        const generated = yield* textGeneration.generateThreadTitle({
          cwd: input.cwd,
          message: input.messageText,
          ...(attachments.length > 0 ? { attachments } : {}),
          modelSelection,
        });
        if (!generated) return;

        const thread = yield* resolveThread(input.threadId);
        if (!thread) return;
        if (!canReplaceThreadTitle(thread.title, input.titleSeed)) {
          return;
        }

        yield* orchestrationEngine.dispatch({
          type: "thread.meta.update",
          commandId: yield* serverCommandId("thread-title-rename"),
          threadId: input.threadId,
          title: generated.title,
        });
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("provider command reactor failed to generate or rename thread title", {
            threadId: input.threadId,
            cwd: input.cwd,
            cause: Cause.pretty(cause),
          }),
        ),
      );
    },
  );

  // Supersede-collapse used to eat message bursts: when several user messages
  // arrived while no turn could start (dead CLI, restart churn), every message
  // except the newest was cancelled as "turn-start was superseded" — and
  // because an attached CLI session never re-reads thread history, the
  // superseded texts were never delivered anywhere. The winning turn therefore
  // carries every recent, still-undelivered predecessor along with it.
  const UNDELIVERED_CARRY_WINDOW_MS = 45 * 60 * 1000;
  const collectUndeliveredPredecessors = Effect.fnUntraced(function* (
    thread: OrchestrationThread,
    source: OrchestrationThread["messages"][number],
  ) {
    const sourceIndex = thread.messages.findIndex((message) => message.id === source.id);
    if (sourceIndex <= 0) return [] as ReadonlyArray<OrchestrationThread["messages"][number]>;
    const sourceCreatedAt = Date.parse(source.createdAt);
    // Receipts from the thread snapshot are bounded to the newest 200 rows,
    // which on a tool-heavy thread is minutes against this 45-minute window.
    // Ask the activity projection directly for the same window so a delivered
    // message cannot look undelivered again once its receipt scrolls out of
    // the snapshot - that is what re-folded the same text into turn after
    // turn. The durable set is unioned with the snapshot one, never swapped
    // for it: a receipt seen either way still stops the replay.
    const carryWindowStart = Number.isFinite(sourceCreatedAt)
      ? DateTime.formatIso(
          DateTime.subtract(DateTime.makeUnsafe(sourceCreatedAt), {
            milliseconds: UNDELIVERED_CARRY_WINDOW_MS,
          }),
        )
      : undefined;
    const durablyDeliveredMessageIds =
      carryWindowStart !== undefined && projectionSnapshotQuery.getThreadDeliveredMessageIds
        ? yield* projectionSnapshotQuery
            .getThreadDeliveredMessageIds(thread.id, carryWindowStart)
            .pipe(
              // A read failure must not resurrect delivered messages, but it
              // also must not strand the turn: fall back to the snapshot set.
              Effect.catchCause(() => Effect.succeed(new Set<string>() as ReadonlySet<string>)),
            )
        : (new Set<string>() as ReadonlySet<string>);
    const snapshotDeliveredMessageIds = queuedPromotionCoveredMessageIds(thread.activities ?? []);
    const deliveredMessageIds = {
      has: (messageId: string): boolean =>
        snapshotDeliveredMessageIds.has(messageId) || durablyDeliveredMessageIds.has(messageId),
    };
    // A turn can start and still drop its message: an account or model switch
    // that replaces the session while the turn is compacting history ends the
    // turn "before the message reached the SDK". The turn has a provider turn
    // id, so the probe below would call the message delivered; the failure
    // record says it was not.
    const cancelledBeforeDelivery = new Set<string>();
    for (const activity of thread.activities ?? []) {
      if (activity.kind !== "provider.turn.start.failed") continue;
      const payload = activity.payload as {
        readonly messageId?: unknown;
        readonly deliveryCancelled?: unknown;
      } | null;
      if (payload?.deliveryCancelled === true && typeof payload.messageId === "string") {
        cancelledBeforeDelivery.add(payload.messageId);
      }
    }
    const carried: Array<OrchestrationThread["messages"][number]> = [];
    for (let index = sourceIndex - 1; index >= 0; index -= 1) {
      const candidate = thread.messages[index];
      if (candidate === undefined) break;
      if (candidate.role !== "user") continue;
      if (removedHeldMessageIds(thread.activities).has(candidate.id)) continue;
      if (candidate.inputOrigin === "agent-loop") continue;
      if (candidate.text.startsWith(SETTINGS_UPDATE_MESSAGE_PREFIX)) continue;
      // A message steered into an already-running turn never starts its own
      // provider turn, so the providerTurnId probe below reads it as
      // stranded forever — but the provider consumed it, and the durable
      // message.delivered receipt says so. Without this check every steered
      // message was re-sent (text AND attachments) by every later turn for
      // the whole carry window: observed 2026-08-30 as the same three
      // messages replaying in every post-restart batch, each replay
      // re-embedding their screenshots (~250KB per image per turn).
      if (deliveredMessageIds.has(String(candidate.id))) continue;
      // `removedHeldMessageIds` above still reads `thread.activities`, which
      // is bounded to the newest 200 rows, so a removal receipt can age out
      // on a busy thread. The delivery receipts no longer can — they are read
      // durably above. For a held message the work obligation answers the
      // same question and does not age either.
      if (candidate.queueState !== undefined && candidate.queueState !== "queued") continue;
      const candidateCreatedAt = Date.parse(candidate.createdAt);
      if (
        Number.isFinite(sourceCreatedAt) &&
        Number.isFinite(candidateCreatedAt) &&
        sourceCreatedAt - candidateCreatedAt > UNDELIVERED_CARRY_WINDOW_MS
      ) {
        break;
      }
      // Whether a message reached the provider is decided by its turn, not by
      // a delivery activity: only the claudeAgent driver emits those, and
      // absence would make every predecessor look stranded and get re-sent.
      // A turn-start that produced a real provider turn was delivered; one
      // that produced none was cancelled as superseded and reached nobody.
      const predecessorContext = yield* getPersistedTurnStartContext(thread.id, candidate.id).pipe(
        Effect.map(Option.getOrUndefined),
      );
      if (predecessorContext === undefined) break;
      if (
        predecessorContext.providerTurnId !== null &&
        !cancelledBeforeDelivery.has(String(candidate.id))
      ) {
        break;
      }
      carried.unshift(candidate);
    }
    return carried as ReadonlyArray<OrchestrationThread["messages"][number]>;
  });

  const sendProjectedUserTurn = Effect.fn("sendProjectedUserTurn")(function* (input: {
    readonly thread: OrchestrationThread;
    readonly message: OrchestrationThread["messages"][number];
    readonly context: TurnStartRequestedPayload;
    readonly sendOptions?: ProviderServiceSendTurnOptions;
    /** The transcript already says this message moved to another provider. */
    readonly switchAnnounced?: boolean;
  }) {
    // Delivery records only exist for the claudeAgent driver; other drivers
    // would treat the whole recent history as "undelivered" and re-send it.
    const carryInstanceId =
      input.context.modelSelection?.instanceId ??
      input.thread.session?.providerInstanceId ??
      input.thread.modelSelection.instanceId;
    const removedIds = removedHeldMessageIds(input.thread.activities);
    const coveredIds = queuedPromotionCoveredMessageIds(input.thread.activities);
    // A queued (held) message is released exactly as the person sent it: its
    // own text and attachments as one ordinary turn. Earlier code combined
    // every waiting held message into a single blob; the user's rule
    // (2026-09-06) is that release means "actually sending a message like
    // the user would" — the remaining held messages keep their own delivery
    // obligations and follow one turn at a time, in order.
    const held = isHeldMessageId(input.message.id);
    const heldReleasable =
      held && !removedIds.has(input.message.id) && !coveredIds.has(input.message.id);
    const undeliveredPredecessors = held
      ? []
      : getProviderOrchestrationCapabilities(carryInstanceId).emitsMessageDeliveryActivities
        ? yield* collectUndeliveredPredecessors(input.thread, input.message)
        : [];
    const outgoingText =
      undeliveredPredecessors.length === 0
        ? input.message.text
        : [...undeliveredPredecessors.map((message) => message.text), input.message.text].join(
            "\n\n",
          );
    const carriedAttachments = [
      ...undeliveredPredecessors.flatMap((message) => message.attachments ?? []),
      ...(input.message.attachments ?? []),
    ];
    if (undeliveredPredecessors.length > 0) {
      yield* Effect.logInfo("sendProjectedUserTurn carrying undelivered predecessors").pipe(
        Effect.annotateLogs({
          threadId: input.context.threadId,
          messageId: input.message.id,
          carriedMessageIds: undeliveredPredecessors.map((message) => message.id).join(","),
        }),
      );
    }
    const providerText = providerTextOfMessages(
      [...undeliveredPredecessors, input.message],
      input.context.threadId,
    );
    const sendTurnRequest = yield* buildSendTurnRequestForThread({
      threadId: input.context.threadId,
      messageId: input.message.id,
      messageText: outgoingText,
      ...(undeliveredPredecessors.length > 0
        ? { carriedMessageIds: undeliveredPredecessors.map((message) => message.id) }
        : {}),
      ...(providerText !== undefined ? { providerText } : {}),
      ...(carriedAttachments.length > 0
        ? {
            attachments: carriedAttachments,
            imageMessageIds: [...undeliveredPredecessors, input.message].flatMap((message) =>
              (message.attachments ?? [])
                .filter((file) => file.type === "image")
                .map(() => message.id),
            ),
          }
        : {}),
      ...(input.context.modelSelection !== undefined
        ? { modelSelection: input.context.modelSelection }
        : {}),
      // Agent mode is a server-owned turn loop; providers still receive the
      // normal interactive mode until the next continuation is scheduled.
      interactionMode: providerInteractionMode(input.context.interactionMode),
      createdAt: input.context.createdAt,
    });

    return yield* sendTurnWithModelPolicy(sendTurnRequest, input.sendOptions).pipe(
      Effect.tap((turn) =>
        !heldReleasable
          ? Effect.void
          : appendQueuedTurnPromotionActivity({
              threadId: input.thread.id,
              turnId: turn.turnId,
              messageIds: [input.message.id],
              requestId: input.message.id,
              createdAt: input.context.createdAt,
            }),
      ),
      // Carried text reached the provider inside this turn, but only this
      // turn's own message gets a native receipt. Without one for each
      // carried message the walk above found them undelivered again and
      // folded the same text into every later turn of the carry window
      // (thread b084bc7f, 2026-10-14: one "resume" sent four times).
      Effect.tap((turn) =>
        undeliveredPredecessors.length === 0
          ? Effect.void
          : appendQueuedTurnPromotionActivity({
              threadId: input.thread.id,
              turnId: turn.turnId,
              messageIds: undeliveredPredecessors.map((message) => message.id),
              requestId: input.message.id,
              createdAt: input.context.createdAt,
            }).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.failCause(cause)
                  : Effect.logWarning("sendProjectedUserTurn.carried-receipt-failed", {
                      threadId: input.thread.id,
                      messageId: input.message.id,
                      cause: Cause.pretty(cause),
                    }),
              ),
            ),
      ),
      Effect.flatMap((turn) => {
        const requestedModelSelection = turn.selection ?? input.context.modelSelection;
        const sourceInstanceId =
          input.thread.session?.providerInstanceId ?? input.thread.modelSelection.instanceId;
        const providerSwitched =
          requestedModelSelection !== undefined &&
          requestedModelSelection.instanceId !== sourceInstanceId;
        const settingsUpdateRequested = input.message.text.startsWith(
          SETTINGS_UPDATE_MESSAGE_PREFIX,
        );
        if (requestedModelSelection === undefined) {
          return Effect.succeed(turn);
        }
        return Effect.gen(function* () {
          if (
            input.context.modelSelection !== undefined &&
            modelSelectionStillRequested(input.thread.id, input.context.modelSelection)
          ) {
            yield* orchestrationEngine.dispatch({
              type: "thread.meta.update",
              commandId: yield* serverCommandId("provider-selection-accepted"),
              threadId: input.thread.id,
              // A temporary provider choice must never replace the chat's saved model.
              modelSelection: input.context.modelSelection,
            });
          } else if (input.context.modelSelection !== undefined) {
            yield* Effect.logInfo("provider.selection-accepted.superseded", {
              threadId: input.thread.id,
              messageId: input.message.id,
              requestedInstanceId: requestedModelSelection.instanceId,
            });
          }
          if (providerSwitched && input.switchAnnounced !== true) {
            const targetInfo = yield* providerService.getInstanceInfo(
              requestedModelSelection.instanceId,
            );
            const sourceInfo = yield* previousInstanceInfo(
              sourceInstanceId,
              input.thread.session?.providerName,
              targetInfo.driverKind,
            );
            const lastAssistantMessage = input.thread.messages
              .toReversed()
              .find((entry) => entry.role === "assistant" && entry.text.trim().length > 0);
            const sourceLabel = providerDisplayLabel(sourceInfo.displayName, sourceInfo.driverKind);
            const targetLabel = providerDisplayLabel(targetInfo.displayName, targetInfo.driverKind);
            const { commandId, eventId } = yield* Effect.all({
              commandId: serverCommandId("provider-manual-handoff-activity"),
              eventId: serverEventId(),
            });
            yield* orchestrationEngine.dispatch({
              type: "thread.activity.append",
              commandId,
              threadId: input.thread.id,
              activity: {
                id: eventId,
                tone: "info",
                kind: "provider.handoff.completed",
                summary: `Switched from ${sourceLabel} to ${targetLabel}`,
                payload: {
                  detail: modelSelectionStatusDetail(
                    requestedModelSelection,
                    input.context.interactionMode,
                    input.thread.runtimeMode,
                  ),
                  sourceInstanceId,
                  sourceProvider: sourceInfo.driverKind,
                  sourceLabel,
                  targetInstanceId: requestedModelSelection.instanceId,
                  targetProvider: targetInfo.driverKind,
                  targetLabel,
                  targetModel: requestedModelSelection.model,
                  targetOptions: requestedModelSelection.options ?? null,
                  runtimeMode: input.thread.runtimeMode,
                  interactionMode: input.context.interactionMode,
                  immediateRequirement: input.message.text,
                  inProgressWork: lastAssistantMessage?.text.trim() || null,
                },
                turnId: turn.turnId,
                createdAt: input.context.createdAt,
              },
              createdAt: input.context.createdAt,
            });
          } else if (settingsUpdateRequested) {
            const { commandId, eventId } = yield* Effect.all({
              commandId: serverCommandId("thread-settings-applied-activity"),
              eventId: serverEventId(),
            });
            yield* orchestrationEngine.dispatch({
              type: "thread.activity.append",
              commandId,
              threadId: input.thread.id,
              activity: {
                id: eventId,
                tone: "info",
                kind: "thread.settings.applied",
                summary: "Conversation settings updated",
                payload: {
                  detail: modelSelectionStatusDetail(
                    requestedModelSelection,
                    input.context.interactionMode,
                    input.thread.runtimeMode,
                  ),
                  targetInstanceId: requestedModelSelection.instanceId,
                  targetModel: requestedModelSelection.model,
                  targetOptions: requestedModelSelection.options ?? null,
                  runtimeMode: input.thread.runtimeMode,
                  interactionMode: input.context.interactionMode,
                },
                turnId: turn.turnId,
                createdAt: input.context.createdAt,
              },
              createdAt: input.context.createdAt,
            });
          }
          return turn;
        });
      }),
    );
  });

  return {
    boundProviderInputForTransport,
    sendTurnWithModelPolicy,
    buildSendTurnRequestForThread,
    maybeGenerateAndRenameWorktreeBranchForFirstTurn,
    maybeGenerateThreadTitleForFirstTurn,
    UNDELIVERED_CARRY_WINDOW_MS,
    collectUndeliveredPredecessors,
    sendProjectedUserTurn,
  };
}

export type TurnDispatch = ReturnType<typeof makeTurnDispatch>;
