import { appendImageFeedback } from "@t3tools/client-runtime/state/image-markup";
import { canResumeFailedThreadSession } from "@t3tools/client-runtime/state/thread-activity";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  MessageId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ModelSelection,
  type TurnId,
} from "@t3tools/contracts";
import { backgroundHeldMessageId } from "@t3tools/shared/heldMessages";
import { formatEditedMessagePrompt, makeEditedMessageId } from "@t3tools/shared/messageEdit";
import { buildSettingsUpdatePrompt } from "@t3tools/shared/settingsPrompt";
import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { truncateReplyQuote, useComposerQuoteStore } from "../../composerQuote";
import { useDiffPanelStore } from "../../diffPanelStore";
import { runCompactAndContinue } from "../../lib/lowContextWarning";
import { readLocalApi } from "../../localApi";
import { useRightPanelStore } from "../../rightPanelStore";
import { newMessageId, randomUUID } from "~/lib/utils";
import type { ImageMarkupAction } from "../chat/ChatImageMarkup";
import { formatOutgoingPrompt } from "../chat/chatViewHelpers";
import type { ExpandedImagePreview } from "../chat/ExpandedImagePreview";
import type { useChatUsageLockedBulkResume } from "../chat/useChatPausedThreadRecovery";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { buildThreadTurnInterruptInput, runResumeIncompleteTurn } from "../ChatView.logic";
import type { ChatViewRightPanel } from "./useChatViewRightPanel";
import type { ChatViewSendActions } from "./useChatViewSendActions";
import type { ChatViewThreadState } from "./useChatViewThreadState";
import type { ChatViewTimelineState } from "./useChatViewTimelineState";

export interface UseChatViewTurnLifecycleActionsOptions {
  readonly onSendRef: RefObject<ChatViewSendActions["onSend"]>;
  readonly usageLockedBulkResume: ReturnType<typeof useChatUsageLockedBulkResume>;
}

/**
 * Handles automated and timeline-driven turn lifecycle actions: checkpoint
 * revert, settings application, incomplete-turn resume, compact-and-continue,
 * interrupt, image markup, message editing, and timeline row callbacks.
 */
export function useChatViewTurnLifecycleActions(
  threadState: ChatViewThreadState,
  timelineState: ChatViewTimelineState,
  rightPanel: ChatViewRightPanel,
  options: UseChatViewTurnLifecycleActionsOptions,
) {
  const { onSendRef, usageLockedBulkResume } = options;
  const {
    setPendingUsageLockedSwitch,
    describeModelSelectionName,
    findUsageLockedSwitchCandidates,
  } = usageLockedBulkResume;

  const {
    environmentId,
    onDiffPanelOpen,
    startThreadTurn,
    interruptThreadTurn,
    revertThreadCheckpoint,
    composerDraftTarget,
    transcriptionOwnerKey,
    activeServerThread,
    composerRef,
    chatAuxDialogsRef,
    expandedImageDraftTarget,
    currentImageDraftTarget,
    setOptimisticUserMessages,
    isConnecting,
    isRevertingCheckpoint,
    setIsRevertingCheckpoint,
    sendInFlightRef,
    composerSendScopeRef,
    isServerThread,
    activeThread,
    activeThreadKey,
    activeThreadKeyRef,
    chatViewMountedRef,
    activeProviderAuthenticationPaused,
    runtimeMode,
    interactionMode,
    appliedInteractionMode,
    activeThreadRef,
    activeLatestTurn,
    latestTurnSettled,
    activeEnvironmentUnavailable,
    canQueueLocalMessage,
    activeEnvironmentUnavailableLabel,
    providerStatuses,
  } = threadState;
  const {
    phase,
    contextCompactionActivityCount,
    setIsCompactAndContinueBusy,
    setCompactionOperationStage,
    compactAndContinueInFlightRef,
    resumeIncompleteTurnInFlightRef,
    setIsResumeIncompleteTurnBusy,
    isApplyingComposerSettings,
    setIsApplyingComposerSettings,
    setInterruptRequestedThreadKey,
    isInterrupting,
    resumableAssistantMessageId,
    compactionCompletionWaiterRef,
    activeProposedPlan,
    beginLocalDispatch,
    resetLocalDispatch,
    isSendBusy,
    isWorking,
    backgroundInterruptionFor,
    resumableRuntimeErrorActivityId,
    revertTurnCountByUserMessageId,
    setThreadError,
  } = timelineState;
  const { prepareTimelineForSend } = rightPanel;

  const activeProviderInstanceId =
    activeThread?.session?.providerInstanceId ?? activeThread?.modelSelection.instanceId;
  const activeProviderSupportsRollback =
    providerStatuses.find((provider) => provider.instanceId === activeProviderInstanceId)
      ?.runtimeCapabilities?.threadRollback !== false;

  const onRevertToTurnCount = useCallback(
    async (turnCount: number) => {
      const localApi = readLocalApi();
      if (!localApi || !activeThread || isRevertingCheckpoint) return;

      if (!activeProviderSupportsRollback) {
        setThreadError(activeThread.id, "This provider does not support reverting checkpoints.");
        return;
      }

      if (activeEnvironmentUnavailable && activeEnvironmentUnavailableLabel) {
        setThreadError(
          activeThread.id,
          `Reconnect ${activeEnvironmentUnavailableLabel} before reverting checkpoints.`,
        );
        return;
      }
      if (phase === "running" || isSendBusy || isConnecting) {
        setThreadError(activeThread.id, "Interrupt the current turn before reverting checkpoints.");
        return;
      }
      const confirmed = await localApi.dialogs.confirm(
        [
          `Revert this thread to checkpoint ${turnCount}?`,
          "This will discard newer messages and turn diffs in this thread.",
          "This action cannot be undone.",
        ].join("\n"),
      );
      if (!confirmed) {
        return;
      }

      setIsRevertingCheckpoint(true);
      setThreadError(activeThread.id, null);
      const result = await revertThreadCheckpoint({
        environmentId,
        input: {
          threadId: activeThread.id,
          turnCount,
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setThreadError(
          activeThread.id,
          error instanceof Error ? error.message : "Failed to revert thread state.",
        );
      }
      setIsRevertingCheckpoint(false);
    },
    [
      activeProviderSupportsRollback,
      activeThread,
      activeEnvironmentUnavailable,
      activeEnvironmentUnavailableLabel,
      environmentId,
      isConnecting,
      isRevertingCheckpoint,
      isSendBusy,
      phase,
      revertThreadCheckpoint,
      setIsRevertingCheckpoint,
      setThreadError,
    ],
  );

  const sendAutomatedConversationTurn = useCallback(
    async (
      text: string,
      turnOptions?: {
        rawProviderCommand?: boolean;
        preserveExactText?: boolean;
        /** The plan this turn carries out, marked implemented when it starts. */
        sourceProposedPlanId?: string;
        /** Runs the turn here instead of on the composer's selection. */
        modelSelection?: ModelSelection;
      },
    ) => {
      if (!activeThread || !isServerThread || sendInFlightRef.current) {
        throw new Error("This thread is not ready to send another turn.");
      }
      const sendCtx = composerRef.current?.getSendContext();
      if (!sendCtx || (!sendCtx.providerAvailable && turnOptions?.modelSelection === undefined)) {
        throw new Error("The active provider is unavailable.");
      }

      const createdAt = new Date().toISOString();
      const messageText =
        turnOptions?.rawProviderCommand || turnOptions?.preserveExactText
          ? text
          : formatOutgoingPrompt({
              provider: sendCtx.selectedProvider,
              model: sendCtx.selectedModel,
              models: sendCtx.selectedProviderModels,
              effort: sendCtx.selectedPromptEffort,
              text,
            });
      const modelSelection = turnOptions?.modelSelection ?? sendCtx.selectedModelSelection;
      const interruption = backgroundInterruptionFor(modelSelection, messageText);
      const messageId = MessageId.make(
        interruption ? backgroundHeldMessageId(newMessageId(), interruption) : newMessageId(),
      );

      const sendScope = composerSendScopeRef.current;
      const ownsComposer = () =>
        chatViewMountedRef.current &&
        activeThreadKeyRef.current === activeThreadKey &&
        composerSendScopeRef.current === sendScope;
      sendInFlightRef.current = true;
      beginLocalDispatch({ preparingWorktree: false });
      setThreadError(activeThread.id, null);
      if (interruption === null) {
        prepareTimelineForSend(messageId);
        setOptimisticUserMessages((existing) => [
          ...existing,
          {
            id: messageId,
            role: "user",
            text: messageText,
            turnId: null,
            createdAt,
            updatedAt: createdAt,
            streaming: false,
          },
        ]);
      }

      const startResult = await startThreadTurn({
        environmentId,
        input: {
          commandId: CommandId.make(`automated-chat-turn:${messageId}`),
          threadId: activeThread.id,
          message: {
            messageId,
            role: "user",
            text: messageText,
            attachments: [],
          },
          modelSelection,
          titleSeed: activeThread.title,
          runtimeMode,
          interactionMode,
          ...(turnOptions?.sourceProposedPlanId === undefined
            ? {}
            : {
                sourceProposedPlan: {
                  threadId: activeThread.id,
                  planId: turnOptions.sourceProposedPlanId,
                },
              }),
          createdAt,
        },
      });
      if (ownsComposer()) {
        sendInFlightRef.current = false;
        resetLocalDispatch();
      }
      if (startResult._tag === "Success") {
        return;
      }

      setOptimisticUserMessages((existing) =>
        existing.filter((message) => message.id !== messageId),
      );
      if (isAtomCommandInterrupted(startResult)) {
        throw new Error("The chat command was interrupted.");
      }
      const cause = squashAtomCommandFailure(startResult);
      throw cause instanceof Error ? cause : new Error("Failed to start the provider turn.");
    },
    [
      activeThread,
      activeThreadKey,
      activeThreadKeyRef,
      appliedInteractionMode,
      backgroundInterruptionFor,
      beginLocalDispatch,
      chatViewMountedRef,
      composerRef,
      composerSendScopeRef,
      environmentId,
      interactionMode,
      isServerThread,
      prepareTimelineForSend,
      resetLocalDispatch,
      runtimeMode,
      sendInFlightRef,
      setOptimisticUserMessages,
      setThreadError,
      startThreadTurn,
    ],
  );

  const applyComposerSettingsNow = useCallback(
    (description: string) => {
      if (isApplyingComposerSettings) return;
      setIsApplyingComposerSettings(true);
      // Applying Build or Agent tells the agent to "continue the current task",
      // which with a plan waiting means building it - the documented way to
      // apply a plan besides Implement - so the turn carries that plan.
      const appliesWaitingPlan = interactionMode !== "plan" && activeProposedPlan !== null;
      void sendAutomatedConversationTurn(buildSettingsUpdatePrompt(description), {
        preserveExactText: true,
        ...(appliesWaitingPlan ? { sourceProposedPlanId: activeProposedPlan.id } : {}),
      })
        .catch((error: unknown) => {
          const message =
            error instanceof Error ? error.message : "Failed to apply conversation settings.";
          if (activeThread) setThreadError(activeThread.id, message);
        })
        .finally(() => setIsApplyingComposerSettings(false));
    },
    [
      activeProposedPlan,
      activeThread,
      interactionMode,
      isApplyingComposerSettings,
      sendAutomatedConversationTurn,
      setIsApplyingComposerSettings,
      setThreadError,
    ],
  );

  const onApplyComposerSettings = useCallback(
    (description: string) => {
      if (isApplyingComposerSettings) return;
      const nextSelection = composerRef.current?.getSendContext().selectedModelSelection;
      if (
        activeServerThread &&
        nextSelection &&
        (activeServerThread.modelSelection.instanceId !== nextSelection.instanceId ||
          activeServerThread.modelSelection.model !== nextSelection.model ||
          (activeServerThread.session?.providerInstanceId != null &&
            activeServerThread.session.providerInstanceId !== nextSelection.instanceId))
      ) {
        const candidates = findUsageLockedSwitchCandidates(activeServerThread, nextSelection);
        if (candidates.length > 0) {
          setPendingUsageLockedSwitch({
            kind: "usage-locked",
            targetModelName: describeModelSelectionName(nextSelection),
            threads: candidates,
            mode: "before-switch",
            applyThisChat: () => applyComposerSettingsNow(description),
          });
          return;
        }
      }
      applyComposerSettingsNow(description);
    },
    [
      activeServerThread,
      applyComposerSettingsNow,
      composerRef,
      describeModelSelectionName,
      findUsageLockedSwitchCandidates,
      isApplyingComposerSettings,
      setPendingUsageLockedSwitch,
    ],
  );

  const resumableSessionFailure = canResumeFailedThreadSession(activeThread);
  const onResumeIncompleteTurn = useCallback(
    (modelSelection?: ModelSelection) => {
      if (
        !activeThread ||
        (resumableAssistantMessageId === null &&
          resumableRuntimeErrorActivityId === null &&
          !resumableSessionFailure) ||
        isWorking ||
        activeEnvironmentUnavailable ||
        resumeIncompleteTurnInFlightRef.current ||
        sendInFlightRef.current
      ) {
        return;
      }

      setIsResumeIncompleteTurnBusy(true);
      void runResumeIncompleteTurn({
        inFlightRef: resumeIncompleteTurnInFlightRef,
        send: (message) =>
          sendAutomatedConversationTurn(message, {
            preserveExactText: true,
            ...(modelSelection === undefined ? {} : { modelSelection }),
          }),
      })
        .catch((error: unknown) => {
          const message =
            error instanceof Error ? error.message : "Failed to resume the incomplete response.";
          setThreadError(activeThread.id, message);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Could not resume response",
              description: message,
            }),
          );
        })
        .finally(() => {
          setIsResumeIncompleteTurnBusy(false);
        });
    },
    [
      activeProviderSupportsRollback,
      activeThread,
      activeEnvironmentUnavailable,
      isWorking,
      resumableAssistantMessageId,
      resumableRuntimeErrorActivityId,
      resumableSessionFailure,
      resumeIncompleteTurnInFlightRef,
      sendAutomatedConversationTurn,
      sendInFlightRef,
      setIsResumeIncompleteTurnBusy,
      setThreadError,
    ],
  );

  useEffect(() => {
    const waiter = compactionCompletionWaiterRef.current;
    if (!waiter || waiter.settled) return;
    if (!activeThreadKey || activeThreadKey !== waiter.threadKey) {
      waiter.settled = true;
      waiter.reject(new Error("The active thread changed before compaction completed."));
      return;
    }
    if (
      contextCompactionActivityCount > waiter.baselineActivityCount &&
      latestTurnSettled &&
      phase !== "running"
    ) {
      waiter.settled = true;
      waiter.resolve();
      return;
    }
    if (
      activeLatestTurn?.turnId !== waiter.baselineTurnId &&
      latestTurnSettled &&
      phase !== "running" &&
      contextCompactionActivityCount === waiter.baselineActivityCount
    ) {
      waiter.settled = true;
      waiter.reject(
        new Error("The provider finished without confirming that context was compacted."),
      );
    }
  }, [
    activeLatestTurn?.turnId,
    activeThreadKey,
    compactionCompletionWaiterRef,
    contextCompactionActivityCount,
    latestTurnSettled,
    phase,
  ]);

  const onCompactAndContinue = useCallback(() => {
    if (
      compactAndContinueInFlightRef.current ||
      !activeThread ||
      !activeThreadKey ||
      isWorking ||
      !latestTurnSettled
    ) {
      return;
    }

    compactAndContinueInFlightRef.current = true;
    setIsCompactAndContinueBusy(true);
    const completion = new Promise<void>((resolve, reject) => {
      compactionCompletionWaiterRef.current = {
        threadKey: activeThreadKey,
        baselineActivityCount: contextCompactionActivityCount,
        baselineTurnId: activeLatestTurn?.turnId ?? null,
        settled: false,
        resolve,
        reject,
      };
    });

    void runCompactAndContinue({
      onStageChange: setCompactionOperationStage,
      startCompaction: () =>
        sendAutomatedConversationTurn("/compact", { rawProviderCommand: true }),
      awaitCompactionComplete: () => completion,
      sendContinuation: () =>
        sendAutomatedConversationTurn(
          "Continue the conversation from where you left off after compacting the context.",
        ),
    })
      .catch((error: unknown) => {
        const message =
          error instanceof Error ? error.message : "Failed to compact and continue this thread.";
        setThreadError(activeThread.id, message);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not compact and continue",
            description: message,
          }),
        );
      })
      .finally(() => {
        compactionCompletionWaiterRef.current = null;
        compactAndContinueInFlightRef.current = false;
        setIsCompactAndContinueBusy(false);
        setCompactionOperationStage(null);
      });
  }, [
    activeLatestTurn?.turnId,
    activeThread,
    activeThreadKey,
    compactAndContinueInFlightRef,
    compactionCompletionWaiterRef,
    contextCompactionActivityCount,
    isWorking,
    latestTurnSettled,
    sendAutomatedConversationTurn,
    setCompactionOperationStage,
    setIsCompactAndContinueBusy,
    setThreadError,
  ]);

  const onInterrupt = async () => {
    if (!activeThread || !activeThreadKey || isInterrupting) return;
    setInterruptRequestedThreadKey(activeThreadKey);
    // Stop is a hard cancel of this turn — clear a sticky provider error so a
    // fallback/unavailable banner cannot keep the thread looking broken while
    // the harness is being killed.
    setThreadError(activeThread.id, null);
    const result = await interruptThreadTurn({
      environmentId,
      input: buildThreadTurnInterruptInput(activeThread),
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setInterruptRequestedThreadKey(null);
      const error = squashAtomCommandFailure(result);
      setThreadError(
        activeThread.id,
        error instanceof Error ? error.message : "Failed to interrupt the current turn.",
      );
    }
  };

  useLayoutEffect(() => {
    currentImageDraftTarget.current = composerDraftTarget;
  }, [composerDraftTarget, currentImageDraftTarget]);
  const onExpandTimelineImage = useCallback(
    (preview: ExpandedImagePreview) => {
      expandedImageDraftTarget.current = currentImageDraftTarget.current;
      chatAuxDialogsRef.current?.openExpandedImage(preview);
    },
    [chatAuxDialogsRef, currentImageDraftTarget, expandedImageDraftTarget],
  );
  const applyImageMarkup = useCallback(
    async (file: File, feedback: string, action: ImageMarkupAction) => {
      const target = expandedImageDraftTarget.current;
      if (target === null) throw new Error("This chat draft is unavailable.");
      const id = randomUUID();
      const image = {
        id,
        type: "image" as const,
        name: file.name,
        mimeType: file.type,
        sizeBytes: file.size,
        file,
      };
      if (action === "send") {
        const prompt = feedback.trim();
        if (prompt.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
          throw new Error("Shorten the prompt before sending this image.");
        }
        const current = currentImageDraftTarget.current;
        const sameChat =
          typeof target === "string" || typeof current === "string"
            ? target === current
            : scopedThreadKey(target) === scopedThreadKey(current);
        if (!sameChat) throw new Error("Reopen the image in its chat to send it.");
        const previewUrl = URL.createObjectURL(file);
        try {
          const sent = await onSendRef.current(undefined, undefined, {
            imageMarkup: { image: { ...image, previewUrl }, prompt },
          });
          if (!sent)
            throw new Error("The chat could not send this image. Your edit is still here.");
        } finally {
          URL.revokeObjectURL(previewUrl);
        }
        return;
      }
      const store = useComposerDraftStore.getState();
      const draft = store.getComposerDraft(target);
      if ((draft?.images.length ?? 0) >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
        throw new Error("Remove an attachment from this draft before adding another.");
      }
      const sameAttachmentKey = draft?.images.some(
        (attachment) =>
          attachment.name === file.name &&
          attachment.sizeBytes === file.size &&
          attachment.mimeType === file.type,
      );
      const name = sameAttachmentKey
        ? file.name.replace(/\.[^.]+$/u, (ext) => `-${id.slice(0, 8)}${ext}`)
        : file.name;
      store.addImage(target, { ...image, name, previewUrl: URL.createObjectURL(file) });
      if (feedback.trim()) {
        store.setPrompt(target, appendImageFeedback(draft?.prompt ?? "", feedback));
      }
    },
    [currentImageDraftTarget, expandedImageDraftTarget, onSendRef],
  );

  // The timeline's row context is memoized, and these handlers close over the
  // thread, which is a new object on every streamed update. The rows get
  // stable wrappers that call the current handler at call time. The refs are
  // written at commit, not during render: navigation renders in a transition
  // and this view is reused across threads, so a render React discards must
  // not point the rows on screen at another thread's handlers.
  const timelineThreadHandlersRef = useRef({ onCompactAndContinue, onResumeIncompleteTurn });
  const openTurnDiffTargetRef = useRef({ activeThreadRef, isServerThread, onDiffPanelOpen });
  useLayoutEffect(() => {
    timelineThreadHandlersRef.current = { onCompactAndContinue, onResumeIncompleteTurn };
    openTurnDiffTargetRef.current = { activeThreadRef, isServerThread, onDiffPanelOpen };
  });
  const onTimelineCompactAndContinue = useCallback(
    () => timelineThreadHandlersRef.current.onCompactAndContinue(),
    [],
  );
  const onTimelineResumeIncompleteTurn = useCallback(
    () => timelineThreadHandlersRef.current.onResumeIncompleteTurn(),
    [],
  );
  const onOpenTurnDiff = useCallback((turnId: TurnId, filePath?: string) => {
    const target = openTurnDiffTargetRef.current;
    if (!target.isServerThread || !target.activeThreadRef) return;
    useDiffPanelStore.getState().selectTurn(target.activeThreadRef, turnId, filePath);
    useRightPanelStore.getState().open(target.activeThreadRef, "diff");
    target.onDiffPanelOpen?.();
  }, []);
  // Both the Map and the revert handler are read from refs at call-time so
  // the callback reference is fully stable and never busts context identity.
  const revertTurnCountRef = useRef(revertTurnCountByUserMessageId);
  const onRevertToTurnCountRef = useRef(onRevertToTurnCount);
  useLayoutEffect(() => {
    revertTurnCountRef.current = revertTurnCountByUserMessageId;
    onRevertToTurnCountRef.current = onRevertToTurnCount;
  }, [onRevertToTurnCount, revertTurnCountByUserMessageId]);
  const onRevertUserMessage = useCallback((messageId: MessageId) => {
    const targetTurnCount = revertTurnCountRef.current.get(messageId);
    if (typeof targetTurnCount !== "number") {
      return;
    }
    void onRevertToTurnCountRef.current(targetTurnCount);
  }, []);
  const onDeleteMessage = useCallback(
    (messageId: MessageId) => {
      chatAuxDialogsRef.current?.openDeleteMessage(messageId);
    },
    [chatAuxDialogsRef],
  );

  const onEditUserMessageImpl = async (input: {
    readonly messageId: MessageId;
    readonly originalText: string;
    readonly editedText: string;
  }): Promise<boolean> => {
    if (!activeThread || !isServerThread) return false;
    if (
      activeProviderAuthenticationPaused ||
      isSendBusy ||
      isConnecting ||
      (activeEnvironmentUnavailable && !canQueueLocalMessage) ||
      sendInFlightRef.current
    ) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: "Edit not sent",
          description: "Wait for the current send or connection state to settle, then try again.",
        }),
      );
      return false;
    }
    const editedTrimmed = input.editedText.trim();
    if (editedTrimmed.length === 0 || editedTrimmed === input.originalText.trim()) {
      return false;
    }
    const sendCtx = composerRef.current?.getSendContext();
    const editModelSelection = sendCtx?.selectedModelSelection ?? activeThread.modelSelection;
    const editPrompt = formatEditedMessagePrompt({
      originalText: input.originalText,
      editedText: editedTrimmed,
    });
    const outgoingText = sendCtx
      ? formatOutgoingPrompt({
          provider: sendCtx.selectedProvider,
          model: sendCtx.selectedModel,
          models: sendCtx.selectedProviderModels,
          effort: sendCtx.selectedPromptEffort,
          text: editPrompt,
        })
      : editPrompt;

    const editInterruption = backgroundInterruptionFor(editModelSelection, outgoingText);
    const holdEdit = editInterruption !== null;
    const baseEditMessageId = makeEditedMessageId(input.messageId, newMessageId());
    const editMessageId = MessageId.make(
      editInterruption
        ? backgroundHeldMessageId(baseEditMessageId, editInterruption)
        : baseEditMessageId,
    );
    const createdAt = new Date().toISOString();
    sendInFlightRef.current = true;
    try {
      if (!holdEdit) {
        prepareTimelineForSend(editMessageId);
      }
      setThreadError(activeThread.id, null);
      const result = await startThreadTurn({
        environmentId,
        input: {
          ...(holdEdit ? { commandId: CommandId.make(`queue:${editMessageId}`) } : {}),
          threadId: activeThread.id,
          message: {
            messageId: editMessageId,
            role: "user",
            text: outgoingText,
            attachments: [],
          },
          modelSelection: editModelSelection,
          runtimeMode,
          interactionMode,
          createdAt,
        },
      });
      if (result._tag === "Failure") {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not send edit",
            description: error instanceof Error ? error.message : "Try again.",
          }),
        );
        return false;
      }
      return true;
    } finally {
      sendInFlightRef.current = false;
    }
  };
  const onEditUserMessageImplRef = useRef(onEditUserMessageImpl);
  useLayoutEffect(() => {
    onEditUserMessageImplRef.current = onEditUserMessageImpl;
  });
  const onEditUserMessage = useCallback(
    (input: {
      readonly messageId: MessageId;
      readonly originalText: string;
      readonly editedText: string;
    }) => onEditUserMessageImplRef.current(input),
    [],
  );

  const transcriptionOwnerKeyRef = useRef(transcriptionOwnerKey);
  useLayoutEffect(() => {
    transcriptionOwnerKeyRef.current = transcriptionOwnerKey;
  }, [transcriptionOwnerKey]);
  const onReplyToMessage = useCallback((text: string) => {
    const quoted = truncateReplyQuote(text);
    if (quoted.length === 0) return;
    useComposerQuoteStore.getState().requestQuote(quoted, transcriptionOwnerKeyRef.current);
  }, []);

  return {
    onRevertToTurnCount,
    sendAutomatedConversationTurn,
    applyComposerSettingsNow,
    onApplyComposerSettings,
    resumableSessionFailure,
    onResumeIncompleteTurn,
    onCompactAndContinue,
    onInterrupt,
    onExpandTimelineImage,
    applyImageMarkup,
    timelineThreadHandlersRef,
    openTurnDiffTargetRef,
    onTimelineCompactAndContinue,
    onTimelineResumeIncompleteTurn,
    onOpenTurnDiff,
    revertTurnCountRef,
    onRevertToTurnCountRef,
    onRevertUserMessage,
    onDeleteMessage,
    onEditUserMessageImpl,
    onEditUserMessageImplRef,
    onEditUserMessage,
    transcriptionOwnerKeyRef,
    onReplyToMessage,
  };
}

export type ChatViewTurnLifecycleActions = ReturnType<typeof useChatViewTurnLifecycleActions>;
