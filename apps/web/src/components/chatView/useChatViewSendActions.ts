import { useVibeActiveComposerLock } from "./useVibeActiveComposerLock";
import { IMAGE_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/userMessagePresentation";
import { flattenComposerReferenceLinks } from "@t3tools/shared/composerReferences";
import { backgroundHeldMessageId } from "@t3tools/shared/heldMessages";
import {
  CommandId,
  DEFAULT_MODEL,
  type EnvironmentId,
  MessageId,
  type OrchestrationMessageInputOrigin,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import type { EnvironmentThread } from "@t3tools/client-runtime/state/shell";
import { createModelSelection } from "@t3tools/shared/model";
import { truncate } from "@t3tools/shared/String";
import { RESUME_PROMPT } from "@t3tools/shared/resumePrompt";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { buildTemporaryWorktreeBranchName } from "@t3tools/shared/git";
import {
  parseSideChatSlashCommand,
  sideChatRequestMessage,
} from "@t3tools/shared/sollaFeatureMentions";
import { parsePerfectSlashCommand, perfectRequestMessage } from "@t3tools/shared/perfect";
import { prependWaitingOnYouReply } from "@t3tools/shared/agentAttentionFollowUp";

import { parseStandaloneComposerSlashCommand } from "../../composer-logic";
import { projectActionRequestMessage, parseActionSlashCommand } from "../../projectActionRequest";
import { takePendingTranscriptionToast } from "../../voiceTranscriptionHandoff";
import { dismissVoiceTranscriptionResult } from "../../backgroundTasks";
import { describeSendOverRunningTasks } from "../../providerTasks";
import {
  type ComposerImageAttachment,
  useComposerDraftStore,
  type DraftId,
} from "../../composerDraftStore";
import {
  appendTerminalContextsToPrompt,
  formatTerminalContextLabel,
  stripInlineTerminalContextPlaceholders,
} from "../../lib/terminalContext";
import { appendElementContextsToPrompt, formatElementContextLabel } from "../../lib/elementContext";
import { appendPreviewAnnotationPrompt } from "../../lib/previewAnnotation";
import {
  appendReviewCommentsToPrompt,
  type ReviewCommentContext,
} from "../../reviewCommentContext";
import { appendInterruptedTasksNotice } from "../../lib/interruptedTasksNotice";
import { prepareComposerAttachmentsForSend } from "../../voiceNote";
import { newCommandId, newMessageId, randomHex } from "~/lib/utils";
import { composerDraftMatchesSend } from "../chat/pendingSends";
import { shouldHoldComposerSend } from "../chat/composerSendQueue";
import { formatOutgoingPrompt } from "../chat/chatViewHelpers";
import { runMobileComposerTransition } from "../chat/draftHeroTransition";
import type { ChatPlanActions } from "../chat/useChatPlanActions";
import type { useChatUsageLockedBulkResume } from "../chat/useChatPausedThreadRecovery";
import { detachWaitingOnYou, getWaitingOnYouAttachment } from "../agents/waitingOnYouAttachment";
import { confirmInApp } from "../ui/appConfirm";
import { getThreadSnapshot } from "~/state/entities";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  buildExpiredTerminalContextToastCopy,
  cloneComposerImageForRetry,
  deriveComposerSendState,
  nextQueuedMessageToPromote,
  queuedMessageAutoPromoteDelayMs,
  resolveBlockedSend,
  revokeBlobPreviewUrl,
  runQueuedMessagePromotion,
} from "../ChatView.logic";
import type { ChatViewRightPanel } from "./useChatViewRightPanel";
import type { ChatViewThreadState } from "./useChatViewThreadState";
import type { ChatViewTimelineState } from "./useChatViewTimelineState";

export interface UseChatViewSendActionsOptions {
  readonly onImplementProposedPlan: ChatPlanActions["onImplementProposedPlan"];
  readonly usageLockedBulkResume: ReturnType<typeof useChatUsageLockedBulkResume>;
}

/**
 * Coordinates composer send submission, blocked/deferred send flushing, queued
 * Grok message promotion, and away voice transcript delivery.
 */
export interface ResolvedAwayVoiceSendTarget {
  readonly draftTarget: ScopedThreadRef | DraftId;
  readonly environmentId: EnvironmentId;
  readonly thread: Pick<
    EnvironmentThread,
    "id" | "modelSelection" | "runtimeMode" | "interactionMode"
  >;
}

/**
 * Resolves the authoritative environment and thread metadata for an away
 * voice-transcript send. When `target` pins a specific server thread, always
 * read `environmentId`, `modelSelection`, `runtimeMode`, and `interactionMode`
 * from that target thread instead of the user's currently viewed route/draft.
 */
export function resolveAwayVoiceSendTarget(input: {
  readonly target: ScopedThreadRef | DraftId | undefined;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly activeEnvironmentId: EnvironmentId;
  readonly activeThread:
    | Pick<EnvironmentThread, "id" | "modelSelection" | "runtimeMode" | "interactionMode">
    | null
    | undefined;
  readonly isServerThread: boolean;
  readonly lookupThread: (
    ref: ScopedThreadRef,
  ) => Pick<EnvironmentThread, "id" | "modelSelection" | "runtimeMode" | "interactionMode"> | null;
}): ResolvedAwayVoiceSendTarget | null {
  const draftTarget = input.target ?? input.composerDraftTarget;
  if (typeof draftTarget !== "string") {
    const isViewingTarget =
      input.isServerThread &&
      input.activeThread != null &&
      input.activeThread.id === draftTarget.threadId &&
      input.activeEnvironmentId === draftTarget.environmentId;
    const thread = isViewingTarget ? input.activeThread! : input.lookupThread(draftTarget);
    if (!thread) return null;
    return {
      draftTarget,
      environmentId: draftTarget.environmentId,
      thread,
    };
  }
  if (!input.activeThread || !input.isServerThread) return null;
  return {
    draftTarget,
    environmentId: input.activeEnvironmentId,
    thread: input.activeThread,
  };
}

export function useChatViewSendActions(
  threadState: ChatViewThreadState,
  timelineState: ChatViewTimelineState,
  rightPanel: ChatViewRightPanel,
  options: UseChatViewSendActionsOptions,
) {
  const { onImplementProposedPlan, usageLockedBulkResume } = options;
  const {
    setPendingUsageLockedSwitch,
    describeModelSelectionName,
    findUsageLockedSwitchCandidates,
  } = usageLockedBulkResume;

  const {
    environmentId,
    threadCatchingUp,
    refreshThreadPlanCommand,
    startThreadTurn,
    promoteQueuedThreadTurns,
    queuedMessagePromotionPhasesRef,
    setQueuedMessagePromotionPhases,
    composerDraftTarget,
    activeServerThread,
    clearComposerDraftContent,
    promptRef,
    composerRef,
    isConnecting,
    sendInFlightRef,
    composerSendScopeRef,
    deferredSendOriginRef,
    isServerThread,
    activeThread,
    activeThreadKey,
    activeThreadKeyRef,
    chatViewMountedRef,
    queuedMessagePromotionInFlight,
    activeProviderAuthenticationPaused,
    runtimeMode,
    interactionMode,
    isLocalDraftThread,
    activeProject,
    activeEnvironmentUnavailable,
    canQueueLocalMessage,
    activeEnvironmentUnavailableLabel,
  } = threadState;
  const {
    activePendingProgress,
    onAdvanceActivePendingUserInput,
    onStopProviderTask,
    activeProposedPlan,
    showPlanFollowUpPrompt,
    activePendingApproval,
    beginLocalDispatch,
    resetLocalDispatch,
    isSendBusy,
    readyVoiceTranscriptionTask,
    runningBackgroundTasks,
    backgroundInterruptionFor,
    deliveredMessageIds,
    queuedGrokMessageIds,
    hasQueuedGrokMessages,
    queuedGrokMessageIdsRef,
    deliveredMessageIdsRef,
    awaitingQueuedDeliveryIdsRef,
    queuedGrokDrainActive,
    setQueuedGrokDrainActive,
    setDockedDraftHeroThreadKey,
    isDraftHeroState,
    setThreadError,
    captureDraftHeroComposerRect,
  } = timelineState;
  const {
    handleInteractionModeChange,
    prepareTimelineForSend,
    activeThreadBranch,
    startFromOrigin,
    sendEnvMode,
    localCheckoutBranchMismatch,
  } = rightPanel;

  const vibeComposerLock = useVibeActiveComposerLock({
    environmentId,
    projectId: activeThread?.projectId ?? null,
    threadId: isServerThread ? (activeThread?.id ?? null) : null,
    connectionPhase: threadState.activeEnvironmentUnavailableState?.connection.phase ?? "available",
  });
  const promoteNextQueuedGrokMessage = useCallback(async () => {
    if (vibeComposerLock || !activeThread || !activeThreadKey) return false;
    const nextMessageId = nextQueuedMessageToPromote({
      queuedMessageIds: queuedGrokMessageIdsRef.current,
      deliveredMessageIds: deliveredMessageIdsRef.current,
      promotionInFlight: queuedMessagePromotionPhasesRef.current[activeThreadKey] !== undefined,
      awaitingDeliveryMessageIds: awaitingQueuedDeliveryIdsRef.current,
    });
    if (nextMessageId === null) return false;

    awaitingQueuedDeliveryIdsRef.current = [nextMessageId];
    setQueuedGrokDrainActive(true);
    const threadIdForPromotion = activeThread.id;
    const requestId = newCommandId();

    return runQueuedMessagePromotion({
      phasesRef: queuedMessagePromotionPhasesRef,
      setPhases: setQueuedMessagePromotionPhases,
      threadKey: activeThreadKey,
      messageIds: [nextMessageId],
      requestId,
      promote: async () => {
        const result = await promoteQueuedThreadTurns({
          environmentId,
          input: {
            commandId: requestId,
            threadId: threadIdForPromotion,
            messageIds: [MessageId.make(nextMessageId)],
          },
        });
        if (result._tag === "Failure") {
          if (isAtomCommandInterrupted(result)) return false;
          throw squashAtomCommandFailure(result);
        }
        return true;
      },
      onStart: () => setThreadError(threadIdForPromotion, null),
      onSuccess: () => setThreadError(threadIdForPromotion, null),
      onError: (error) => {
        setQueuedGrokDrainActive(false);
        awaitingQueuedDeliveryIdsRef.current = [];
        setThreadError(
          threadIdForPromotion,
          error instanceof Error ? error.message : "Failed to send the queued Grok messages now.",
        );
      },
    });
  }, [
    vibeComposerLock,
    activeThread,
    activeThreadKey,
    awaitingQueuedDeliveryIdsRef,
    deliveredMessageIdsRef,
    environmentId,
    promoteQueuedThreadTurns,
    queuedGrokMessageIdsRef,
    queuedMessagePromotionPhasesRef,
    setQueuedGrokDrainActive,
    setQueuedMessagePromotionPhases,
    setThreadError,
  ]);

  const promoteQueuedMessagesNow = useCallback(async () => {
    if (vibeComposerLock || !activeThread || !activeThreadKey || !hasQueuedGrokMessages)
      return false;
    setQueuedGrokDrainActive(true);
    return promoteNextQueuedGrokMessage();
  }, [
    vibeComposerLock,
    activeThread,
    activeThreadKey,
    hasQueuedGrokMessages,
    promoteNextQueuedGrokMessage,
    setQueuedGrokDrainActive,
  ]);

  useEffect(() => {
    awaitingQueuedDeliveryIdsRef.current = awaitingQueuedDeliveryIdsRef.current.filter(
      (messageId) => !deliveredMessageIds.has(messageId),
    );
    if (
      vibeComposerLock ||
      (!hasQueuedGrokMessages && awaitingQueuedDeliveryIdsRef.current.length === 0)
    ) {
      if (queuedGrokDrainActive) setQueuedGrokDrainActive(false);
      return;
    }
    if (!activeThreadKey) return;

    const nextMessageId = nextQueuedMessageToPromote({
      queuedMessageIds: queuedGrokMessageIds,
      deliveredMessageIds,
      promotionInFlight: queuedMessagePromotionInFlight,
      awaitingDeliveryMessageIds: awaitingQueuedDeliveryIdsRef.current,
    });
    if (nextMessageId === null) return;

    const delayMs = queuedMessageAutoPromoteDelayMs(queuedGrokDrainActive);
    const timer = window.setTimeout(() => {
      void promoteNextQueuedGrokMessage();
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [
    vibeComposerLock,
    activeThreadKey,
    awaitingQueuedDeliveryIdsRef,
    deliveredMessageIds,
    hasQueuedGrokMessages,
    promoteNextQueuedGrokMessage,
    queuedGrokDrainActive,
    queuedGrokMessageIds,
    queuedMessagePromotionInFlight,
    setQueuedGrokDrainActive,
  ]);

  const onSend = async (
    e?: { preventDefault: () => void },
    inputOrigin?: OrchestrationMessageInputOrigin,
    sendOptions?: {
      readonly sendNow?: boolean;
      readonly allowEmptyResume?: boolean;
      readonly promptOverride?: string;
      readonly imageMarkup?: { readonly image: ComposerImageAttachment; readonly prompt: string };
    },
  ) => {
    e?.preventDefault();
    if (vibeComposerLock && !activePendingProgress) {
      deferredSendOriginRef.current = null;
      return;
    }
    const imageMarkup = sendOptions?.imageMarkup;
    if (imageMarkup && (activePendingProgress || activePendingApproval)) {
      throw new Error("Resolve this chat’s pending question or approval before sending the image.");
    }
    if (
      !activeThread ||
      activeProviderAuthenticationPaused ||
      isSendBusy ||
      isConnecting ||
      (activeEnvironmentUnavailable && !canQueueLocalMessage) ||
      sendInFlightRef.current
    ) {
      // Never a dead button: if the send cannot go, either hold it until the
      // blocker clears or say why. Reported from mobile Safari as pressing
      // send and nothing happening at all, which took force-quitting the
      // browser to escape.
      const blocked = resolveBlockedSend({
        hasThread: activeThread !== null && activeThread !== undefined,
        sendInFlight: isSendBusy || sendInFlightRef.current,
        providerAuthenticationPaused: activeProviderAuthenticationPaused,
        connecting: isConnecting,
        threadCatchingUp,
        environmentUnavailable: activeEnvironmentUnavailable,
        canQueueLocalMessage,
        environmentLabel: activeEnvironmentUnavailableLabel,
      });
      if (imageMarkup) {
        throw new Error(
          blocked.kind === "explain"
            ? blocked.message
            : "This chat is still getting ready. Try sending the image again in a moment.",
        );
      }
      if (blocked.kind === "queue") {
        // Keep what they typed exactly where it is; the flush effect resends
        // this very call once the wait ends.
        deferredSendOriginRef.current = {
          origin: inputOrigin,
          threadKey: activeThreadKey,
          ...(sendOptions?.allowEmptyResume ? { allowEmptyResume: true } : {}),
          ...(sendOptions?.promptOverride !== undefined
            ? { promptOverride: sendOptions.promptOverride }
            : {}),
        };
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: "Message queued",
            description: blocked.message,
            priority: "high",
          }),
        );
      } else if (blocked.kind === "explain") {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: "Message not sent",
            description: blocked.message,
            priority: "high",
          }),
        );
      }
      return;
    }
    if (activePendingProgress) {
      if (readyVoiceTranscriptionTask) {
        dismissVoiceTranscriptionResult(readyVoiceTranscriptionTask.id);
      }
      onAdvanceActivePendingUserInput();
      return;
    }
    const sendCtx = composerRef.current?.getSendContext();
    if (sendCtx?.hasPendingImageDrops) {
      if (imageMarkup) throw new Error("Wait for the draft images to finish attaching.");
      toastManager.add({ type: "info", title: "Images are still attaching" });
      return;
    }
    if (!sendCtx?.providerAvailable) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: "Message not sent",
          description: "No model is available for this conversation right now.",
          priority: "high",
        }),
      );
      return;
    }
    if (readyVoiceTranscriptionTask && !imageMarkup) {
      dismissVoiceTranscriptionResult(readyVoiceTranscriptionTask.id);
    }
    const composerIsEmpty =
      promptRef.current.trim().length === 0 &&
      sendCtx.images.length === 0 &&
      sendCtx.terminalContexts.length === 0 &&
      sendCtx.elementContexts.length === 0 &&
      sendCtx.previewAnnotations.length === 0 &&
      sendCtx.reviewComments.length === 0;
    if (
      composerIsEmpty &&
      hasQueuedGrokMessages &&
      sendOptions?.promptOverride === undefined &&
      !imageMarkup
    ) {
      await promoteQueuedMessagesNow();
      return;
    }
    const {
      selectedProvider: ctxSelectedProvider,
      selectedModel: ctxSelectedModel,
      selectedProviderModels: ctxSelectedProviderModels,
      selectedPromptEffort: ctxSelectedPromptEffort,
      selectedModelSelection: ctxSelectedModelSelection,
    } = sendCtx;
    const composerImages = imageMarkup ? [imageMarkup.image] : sendCtx.images;
    const composerTerminalContexts = imageMarkup ? [] : sendCtx.terminalContexts;
    const composerElementContexts = imageMarkup ? [] : sendCtx.elementContexts;
    const composerPreviewAnnotations = imageMarkup ? [] : sendCtx.previewAnnotations;
    const composerReviewComments = imageMarkup ? [] : sendCtx.reviewComments;
    const draftPrompt = promptRef.current;
    const promptOverride = imageMarkup?.prompt ?? sendOptions?.promptOverride;
    // Strip inline terminal context placeholders (`\uFFFC`) before parsing
    // Solla slash commands so attached terminal chips never break matching or
    // leak into the expanded header/prompt.
    const slashCommandPrompt =
      promptOverride === undefined ? stripInlineTerminalContextPlaceholders(draftPrompt) : "";
    // `/action <request>` asks the agent to set up a project action.
    const actionRequest =
      promptOverride === undefined ? parseActionSlashCommand(slashCommandPrompt) : null;
    if (actionRequest === "") {
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: "Say what the action should do",
          description: "For example: /action start the dev server and open its preview",
        }),
      );
      return;
    }
    const sideChatTask = parseSideChatSlashCommand(slashCommandPrompt);
    if (sideChatTask === "") {
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: "Give the side chat a task",
          description: "For example: /sidechat check the failing tests",
        }),
      );
      return;
    }
    // `/perfect <request>` sends at once; a bare `/perfect` works on the thread's recent work.
    const perfectRequest =
      promptOverride === undefined ? parsePerfectSlashCommand(slashCommandPrompt) : null;
    const isEmptyResumeSend =
      promptOverride === undefined &&
      sendOptions?.allowEmptyResume === true &&
      composerIsEmpty &&
      !(showPlanFollowUpPrompt && activeProposedPlan) &&
      isServerThread &&
      (activeThread.messages.length > 0 || activeThread.latestTurn !== null);
    const promptForSend =
      promptOverride !== undefined
        ? promptOverride
        : isEmptyResumeSend
          ? RESUME_PROMPT
          : actionRequest !== null
            ? projectActionRequestMessage(actionRequest)
            : sideChatTask !== null
              ? sideChatRequestMessage(sideChatTask)
              : perfectRequest !== null
                ? perfectRequestMessage(perfectRequest)
                : draftPrompt;
    const sendScope = composerSendScopeRef.current;
    const ownsComposer = () =>
      chatViewMountedRef.current &&
      activeThreadKeyRef.current === activeThreadKey &&
      composerSendScopeRef.current === sendScope;
    const sentContent = {
      prompt: draftPrompt,
      images: composerImages,
      terminalContexts: composerTerminalContexts,
      elementContexts: composerElementContexts,
      previewAnnotations: composerPreviewAnnotations,
      reviewComments: composerReviewComments,
    };
    const releaseSavedDraft = () => {
      if (imageMarkup) return;
      const currentDraft = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
      if (!composerDraftMatchesSend(currentDraft, sentContent)) return;
      clearComposerDraftContent(composerDraftTarget);
      if (ownsComposer() && promptRef.current === draftPrompt) {
        promptRef.current = "";
        composerRef.current?.resetCursorState();
      }
    };
    const {
      trimmedPrompt: trimmed,
      sendableTerminalContexts: sendableComposerTerminalContexts,
      expiredTerminalContextCount,
      hasSendableContent,
    } = deriveComposerSendState({
      prompt: promptForSend,
      imageCount: composerImages.length,
      terminalContexts: composerTerminalContexts,
      elementContextCount:
        composerElementContexts.length +
        composerPreviewAnnotations.length +
        composerReviewComments.length,
    });
    // Plan Ready takes over only an empty Send, which means "implement".
    // Anything typed or attached goes through the normal path below - in Plan
    // mode as feedback that refines the plan, in Build or Agent as
    // instructions that go with implementing it (the server records the plan
    // as implemented) - so slash commands, images, and contexts work exactly as
    // they do without a plan.
    if (showPlanFollowUpPrompt && activeProposedPlan && !hasSendableContent) {
      const saved = await onImplementProposedPlan(activeProposedPlan);
      if (saved) releaseSavedDraft();
      return;
    }
    const standaloneSlashCommand =
      composerImages.length === 0 &&
      sendableComposerTerminalContexts.length === 0 &&
      composerElementContexts.length === 0 &&
      composerPreviewAnnotations.length === 0 &&
      composerReviewComments.length === 0
        ? parseStandaloneComposerSlashCommand(trimmed)
        : null;
    if (standaloneSlashCommand) {
      if (standaloneSlashCommand === "refresh-plan") {
        // Acts exactly like pressing the refresh button: no message is sent and
        // the turn is untouched. Must be handled before the mode change below,
        // which would otherwise be given a value that is not an interaction
        // mode at all.
        const threadId = activeThread?.id;
        if (threadId) {
          void refreshThreadPlanCommand({ environmentId, input: { threadId } });
        }
      } else {
        handleInteractionModeChange(standaloneSlashCommand);
      }
      promptRef.current = "";
      clearComposerDraftContent(composerDraftTarget);
      composerRef.current?.resetCursorState();
      return;
    }
    if (!hasSendableContent) {
      if (expiredTerminalContextCount > 0) {
        const toastCopy = buildExpiredTerminalContextToastCopy(
          expiredTerminalContextCount,
          "empty",
        );
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: toastCopy.title,
            description: toastCopy.description,
          }),
        );
      }
      return;
    }
    if (!activeProject) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: "Choose a project first",
          description: "This draft no longer points to an available project.",
        }),
      );
      return;
    }
    const threadIdForSend = activeThread.id;
    const isFirstMessage = !isServerThread || activeThread.messages.length === 0;
    const baseBranchForWorktree =
      isFirstMessage && sendEnvMode === "worktree" && !activeThread.worktreePath
        ? activeThreadBranch
        : null;

    // In worktree mode, require an explicit base branch so we don't silently
    // fall back to local execution when branch selection is missing.
    const shouldCreateWorktree =
      isFirstMessage && sendEnvMode === "worktree" && !activeThread.worktreePath;
    if (shouldCreateWorktree && !activeThreadBranch) {
      setThreadError(threadIdForSend, "Select a base branch before sending in New worktree mode.");
      return;
    }

    const sendInterruption = backgroundInterruptionFor(ctxSelectedModelSelection, promptForSend);
    if (
      activeThreadKey !== null &&
      isServerThread &&
      sendInterruption !== null &&
      shouldHoldComposerSend({
        wouldStopBackgroundTasks: true,
        hasSendableContent,
        sendNow: sendOptions?.sendNow === true,
      })
    ) {
      const images = composerImages.map(cloneComposerImageForRetry);
      const terminals = [...sendableComposerTerminalContexts];
      const elements = [...composerElementContexts];
      const annotations = [...composerPreviewAnnotations];
      const reviews = [...composerReviewComments];
      const answeredRequest = imageMarkup ? null : getWaitingOnYouAttachment(activeThreadKey);
      const contextText = appendReviewCommentsToPrompt(
        annotations.reduce(
          (text, annotation) => appendPreviewAnnotationPrompt(text, annotation),
          appendElementContextsToPrompt(
            appendTerminalContextsToPrompt(promptForSend, terminals),
            elements,
          ),
        ),
        reviews,
      );
      const outgoingText =
        isEmptyResumeSend && answeredRequest === null
          ? RESUME_PROMPT
          : formatOutgoingPrompt({
              provider: ctxSelectedProvider,
              model: ctxSelectedModel,
              models: ctxSelectedProviderModels,
              effort: ctxSelectedPromptEffort,
              text:
                (answeredRequest
                  ? prependWaitingOnYouReply(contextText, answeredRequest.title)
                  : contextText) ||
                (images.some((attachment) => attachment.type === "audio")
                  ? "[Voice note attached]"
                  : IMAGE_ONLY_BOOTSTRAP_PROMPT),
            });
      const messageId = MessageId.make(backgroundHeldMessageId(newMessageId(), sendInterruption));
      sendInFlightRef.current = true;
      beginLocalDispatch({ preparingWorktree: false });
      try {
        const attachments = await prepareComposerAttachmentsForSend(images, { environmentId });
        const result = await startThreadTurn({
          environmentId,
          input: {
            commandId: CommandId.make(`queue:${messageId}`),
            threadId: threadIdForSend,
            ...(answeredRequest
              ? {
                  afterReply: {
                    vmAgentId: answeredRequest.vmAgentId,
                    blockerId: answeredRequest.blockerId,
                    answeredInChat: true,
                  },
                }
              : {}),
            message: {
              messageId,
              role: "user",
              text: outgoingText,
              ...(inputOrigin !== undefined ? { inputOrigin } : {}),
              attachments,
            },
            modelSelection: ctxSelectedModelSelection,
            runtimeMode,
            interactionMode,
            createdAt: new Date().toISOString(),
          },
        });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      } catch (error) {
        if (imageMarkup) throw error;
        setThreadError(
          threadIdForSend,
          error instanceof Error
            ? error.message
            : "Could not save queued message. Your draft is unchanged.",
        );
        return;
      } finally {
        if (ownsComposer()) {
          sendInFlightRef.current = false;
          resetLocalDispatch();
        }
        for (const image of images) revokeBlobPreviewUrl(image.previewUrl);
      }
      if (answeredRequest) detachWaitingOnYou(activeThreadKey);
      releaseSavedDraft();
      return true;
    }
    sendInFlightRef.current = true;
    let interruptedTaskTitles: ReadonlyArray<string> = [];
    if (sendInterruption !== null) {
      let confirmed = false;
      try {
        confirmed = await confirmInApp(
          describeSendOverRunningTasks(runningBackgroundTasks.length),
          {
            confirmLabel: "Send anyway",
          },
        );
      } catch {
        confirmed = false;
      }
      if (!confirmed || !ownsComposer()) {
        if (ownsComposer()) {
          sendInFlightRef.current = false;
        }
        return;
      }
      interruptedTaskTitles = runningBackgroundTasks.map(
        (task) => task.title || task.taskType || "Background task",
      );
      for (const task of runningBackgroundTasks) onStopProviderTask(task.taskId);
    }

    const shouldBootstrapCreateThread = isLocalDraftThread && !isServerThread;
    if (isDraftHeroState && activeThreadKey) {
      let resolveDockStarted: (() => void) | undefined;
      const dockStarted = new Promise<void>((resolve) => {
        resolveDockStarted = resolve;
      });
      const dockTransition = runMobileComposerTransition(() => {
        flushSync(() => {
          captureDraftHeroComposerRect();
          setDockedDraftHeroThreadKey(activeThreadKey);
        });
        resolveDockStarted?.();
      });
      void dockTransition.catch(() => resolveDockStarted?.());
      await dockStarted;
    }
    if (ownsComposer()) beginLocalDispatch({ preparingWorktree: Boolean(baseBranchForWorktree) });

    const composerImagesSnapshot = [...composerImages];
    const composerTerminalContextsSnapshot = [...sendableComposerTerminalContexts];
    const composerElementContextsSnapshot = [...composerElementContexts];
    const composerPreviewAnnotationsSnapshot = [...composerPreviewAnnotations];
    const composerReviewCommentsSnapshot: ReviewCommentContext[] = [...composerReviewComments];
    const messageTextWithContexts = appendElementContextsToPrompt(
      appendTerminalContextsToPrompt(promptForSend, composerTerminalContextsSnapshot),
      composerElementContextsSnapshot,
    );
    const messageTextWithPreviewAnnotations = composerPreviewAnnotationsSnapshot.reduce(
      (text, annotation) => appendPreviewAnnotationPrompt(text, annotation),
      messageTextWithContexts,
    );
    const messageTextWithReviewComments = appendReviewCommentsToPrompt(
      messageTextWithPreviewAnnotations,
      composerReviewCommentsSnapshot,
    );
    // Appended last, so the render path can strip it before the blocks that
    // must be trailing to parse — see deriveDisplayedUserMessageState.
    const messageTextWithInterruptedTasks = appendInterruptedTasksNotice(
      messageTextWithReviewComments,
      interruptedTaskTitles,
    );
    // Captured here rather than re-read once the turn starts: this message
    // quotes the request, so it answers it even if the user takes the tag off
    // while the send is still in flight.
    const answeredRequest =
      activeThreadKey === null || imageMarkup ? null : getWaitingOnYouAttachment(activeThreadKey);
    const messageTextForSend =
      answeredRequest === null
        ? messageTextWithInterruptedTasks
        : prependWaitingOnYouReply(messageTextWithInterruptedTasks, answeredRequest.title);
    const messageIdForSend = newMessageId();
    const messageCreatedAt = new Date().toISOString();
    const outgoingMessageText =
      isEmptyResumeSend && answeredRequest === null && interruptedTaskTitles.length === 0
        ? RESUME_PROMPT
        : formatOutgoingPrompt({
            provider: ctxSelectedProvider,
            model: ctxSelectedModel,
            models: ctxSelectedProviderModels,
            effort: ctxSelectedPromptEffort,
            text:
              messageTextForSend ||
              (composerImagesSnapshot.some((attachment) => attachment.type === "audio")
                ? "[Voice note attached]"
                : IMAGE_ONLY_BOOTSTRAP_PROMPT),
          });
    const turnAttachmentsPromise = prepareComposerAttachmentsForSend(composerImagesSnapshot, {
      environmentId,
    });
    if (ownsComposer()) prepareTimelineForSend(messageIdForSend);
    setThreadError(threadIdForSend, null);
    // Keep the draft (including its files) until the outbox transaction commits.

    let firstComposerImageName: string | null = null;
    if (composerImagesSnapshot.length > 0) {
      const firstComposerImage = composerImagesSnapshot[0];
      if (firstComposerImage) {
        firstComposerImageName = firstComposerImage.name;
      }
    }
    // A chat or project mention reads as its title, not as link markup.
    let titleSeed = flattenComposerReferenceLinks(trimmed).trim();
    if (!titleSeed) {
      if (firstComposerImageName) {
        titleSeed = `Image: ${firstComposerImageName}`;
      } else if (composerTerminalContextsSnapshot.length > 0) {
        titleSeed = formatTerminalContextLabel(composerTerminalContextsSnapshot[0]!);
      } else if (composerElementContextsSnapshot.length > 0) {
        titleSeed = formatElementContextLabel(composerElementContextsSnapshot[0]!);
      } else {
        titleSeed = "New thread";
      }
    }
    const title = truncate(titleSeed);
    const threadCreateModelSelection = createModelSelection(
      ctxSelectedModelSelection.instanceId,
      ctxSelectedModel || activeProject.defaultModelSelection?.model || DEFAULT_MODEL,
      ctxSelectedModelSelection.options,
    );

    let failure: AtomCommandResult<unknown, unknown> | null = null;
    const turnAttachmentsResult = await settlePromise(() => turnAttachmentsPromise);
    if (failure === null && turnAttachmentsResult._tag === "Failure") {
      failure = turnAttachmentsResult;
    }

    const sendSourceThread = activeServerThread;
    let turnStartSucceeded = false;
    if (failure === null && turnAttachmentsResult._tag === "Success") {
      const bootstrap =
        shouldBootstrapCreateThread || baseBranchForWorktree
          ? {
              ...(shouldBootstrapCreateThread
                ? {
                    createThread: {
                      projectId: activeProject.id,
                      title,
                      modelSelection: threadCreateModelSelection,
                      runtimeMode,
                      interactionMode,
                      branch: activeThreadBranch,
                      worktreePath: activeThread.worktreePath,
                      createdAt: activeThread.createdAt,
                    },
                  }
                : {}),
              ...(baseBranchForWorktree
                ? {
                    prepareWorktree: {
                      projectCwd: activeProject.workspaceRoot,
                      baseBranch: baseBranchForWorktree,
                      branch: buildTemporaryWorktreeBranchName(randomHex),
                      ...(startFromOrigin ? { startFromOrigin: true } : {}),
                    },
                    runSetupScript: true,
                  }
                : {}),
            }
          : undefined;
      if (ownsComposer()) beginLocalDispatch({ preparingWorktree: false });
      const startResult = await startThreadTurn({
        environmentId,
        input: {
          threadId: threadIdForSend,
          ...(answeredRequest
            ? {
                afterReply: {
                  vmAgentId: answeredRequest.vmAgentId,
                  blockerId: answeredRequest.blockerId,
                  answeredInChat: true,
                },
              }
            : {}),
          message: {
            messageId: messageIdForSend,
            role: "user",
            text: outgoingMessageText,
            ...(inputOrigin !== undefined ? { inputOrigin } : {}),
            attachments: turnAttachmentsResult.value,
          },
          modelSelection: ctxSelectedModelSelection,
          titleSeed: title,
          ...(isServerThread
            ? {
                metadata: {
                  ...(isFirstMessage ? { title } : {}),
                  ...(localCheckoutBranchMismatch
                    ? { branch: localCheckoutBranchMismatch.currentBranch, worktreePath: null }
                    : {}),
                },
              }
            : {}),
          runtimeMode,
          interactionMode,
          ...(bootstrap ? { bootstrap } : {}),
          createdAt: messageCreatedAt,
        },
      });
      if (startResult._tag === "Failure") {
        failure = startResult;
      } else {
        turnStartSucceeded = true;
      }
    }

    if (failure !== null) {
      const error = squashAtomCommandFailure(failure);
      setThreadError(
        threadIdForSend,
        error instanceof Error
          ? error.message
          : "Could not save message. Your draft is still here.",
      );
    } else if (turnStartSucceeded) {
      releaseSavedDraft();
      if (answeredRequest && activeThreadKey) detachWaitingOnYou(activeThreadKey);
      if (
        sendSourceThread &&
        (sendSourceThread.modelSelection.instanceId !== ctxSelectedModelSelection.instanceId ||
          sendSourceThread.modelSelection.model !== ctxSelectedModelSelection.model ||
          (sendSourceThread.session?.providerInstanceId != null &&
            sendSourceThread.session.providerInstanceId !== ctxSelectedModelSelection.instanceId))
      ) {
        const candidates = findUsageLockedSwitchCandidates(
          sendSourceThread,
          ctxSelectedModelSelection,
        );
        if (candidates.length > 0) {
          setPendingUsageLockedSwitch({
            kind: "usage-locked",
            targetModelName: describeModelSelectionName(ctxSelectedModelSelection),
            threads: candidates,
            mode: "after-switch",
          });
        }
      }
    }
    if (ownsComposer()) {
      sendInFlightRef.current = false;
      resetLocalDispatch();
      if (!turnStartSucceeded) {
        setDockedDraftHeroThreadKey((currentThreadKey) =>
          currentThreadKey === activeThreadKey ? null : currentThreadKey,
        );
      }
    }
    if (failure !== null && imageMarkup) throw squashAtomCommandFailure(failure);
    return turnStartSucceeded;
  };

  const onSendRef = useRef(onSend);
  useLayoutEffect(() => {
    onSendRef.current = onSend;
  });
  // Reports whether the send actually started. The caller closes the
  // "Transcription ready" card on the strength of that: closing over a send
  // that silently returned early would drop the user's words with no trace.
  const sendAwayVoiceTranscriptRef = useRef<
    (transcript: string, target?: ScopedThreadRef | DraftId) => boolean
  >(() => false);
  // `target` pins the send to the conversation the recording belongs to.
  // Synced on layout commit so a transcript offered for a thread the user has
  // since navigated away from resolves cleanly via `target` without mutating
  // refs during render.
  useLayoutEffect(() => {
    sendAwayVoiceTranscriptRef.current = (transcript, target) => {
      const resolved = resolveAwayVoiceSendTarget({
        target,
        composerDraftTarget,
        activeEnvironmentId: environmentId,
        activeThread,
        isServerThread,
        lookupThread: getThreadSnapshot,
      });
      if (!resolved) return false;
      const { draftTarget, environmentId: sendEnvironmentId, thread: targetThread } = resolved;
      const draftStore = useComposerDraftStore.getState();
      const draft = draftStore.getComposerDraft(draftTarget);
      const prompt = draft?.prompt?.trim() || transcript.trim();
      if (prompt.length === 0) return false;
      // Screenshots the user dropped in the composer belong to this message. The
      // away-send used to post the transcript with `attachments: []`, silently
      // leaving them behind in the draft.
      const draftImages = [...(draft?.images ?? [])];
      const threadIdForSend = targetThread.id;
      const createdAt = new Date().toISOString();
      const modelSelection = targetThread.modelSelection;
      const interruption =
        activeThread != null &&
        threadIdForSend === activeThread.id &&
        sendEnvironmentId === environmentId
          ? backgroundInterruptionFor(modelSelection, prompt)
          : null;
      const messageId = MessageId.make(
        interruption ? backgroundHeldMessageId(newMessageId(), interruption) : newMessageId(),
      );
      const runtimeModeForSend = targetThread.runtimeMode;
      const interactionModeForSend = targetThread.interactionMode;
      if (readyVoiceTranscriptionTask) {
        dismissVoiceTranscriptionResult(readyVoiceTranscriptionTask.id);
      }
      void prepareComposerAttachmentsForSend(draftImages, { environmentId: sendEnvironmentId })
        // A screenshot that will not encode must not cost the user their words.
        .catch(() => [] as ReadonlyArray<never>)
        .then((attachments) =>
          startThreadTurn({
            environmentId: sendEnvironmentId,
            input: {
              threadId: threadIdForSend,
              message: {
                messageId,
                role: "user",
                text: prompt,
                inputOrigin: "transcription",
                attachments,
              },
              modelSelection,
              runtimeMode: runtimeModeForSend,
              interactionMode: interactionModeForSend,
              createdAt,
            },
          }),
        )
        .then((result) => {
          if (result._tag === "Success") {
            const current = useComposerDraftStore.getState().getComposerDraft(draftTarget);
            if (draft && composerDraftMatchesSend(current, draft))
              clearComposerDraftContent(draftTarget);
            return;
          }
          if (isAtomCommandInterrupted(result)) return;
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not send transcription",
              description:
                error instanceof Error ? error.message : "Failed to send the transcript.",
            }),
          );
        });
      return true;
    };
  });
  // Walking back into the conversation retires its "Transcription ready" card.
  // The transcript is already restored into the composer in front of them, so
  // leaving a live Send button up is just a second way to post the same words.
  useEffect(() => {
    if (activeThreadKey === null) return;
    const toastId = takePendingTranscriptionToast(activeThreadKey);
    if (toastId !== null) toastManager.close(toastId);
  }, [activeThreadKey]);

  // Flushes a send the user made while the conversation was still catching up.
  // Their text never left the composer, so replaying the call sends exactly
  // what they wrote — and if they kept editing in the meantime, it sends the
  // edited version, which is what someone who kept typing would expect.
  useEffect(() => {
    if (vibeComposerLock) deferredSendOriginRef.current = null;
    if (deferredSendOriginRef.current === null) return;
    if (threadCatchingUp || isConnecting || isSendBusy || sendInFlightRef.current) return;
    const deferred = deferredSendOriginRef.current;
    // Navigating away while the wait was still running means the text they
    // queued belongs to a conversation they left. Drop it rather than post it
    // into whatever thread happens to be open now.
    if (deferred.threadKey !== activeThreadKey) {
      deferredSendOriginRef.current = null;
      return;
    }
    deferredSendOriginRef.current = null;
    void onSendRef.current(
      undefined,
      deferred.origin,
      deferred.allowEmptyResume || deferred.promptOverride !== undefined
        ? {
            ...(deferred.allowEmptyResume ? { allowEmptyResume: true } : {}),
            ...(deferred.promptOverride !== undefined
              ? { promptOverride: deferred.promptOverride }
              : {}),
          }
        : undefined,
    );
  }, [
    activeThreadKey,
    deferredSendOriginRef,
    isConnecting,
    isSendBusy,
    sendInFlightRef,
    vibeComposerLock,
    threadCatchingUp,
  ]);

  return {
    promoteNextQueuedGrokMessage,
    promoteQueuedMessagesNow,
    vibeComposerLock,
    onSend,
    onSendRef,
    sendAwayVoiceTranscriptRef,
  };
}

export type ChatViewSendActions = ReturnType<typeof useChatViewSendActions>;
