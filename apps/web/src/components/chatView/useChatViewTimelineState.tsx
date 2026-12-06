import { defaultInstanceIdForDriver } from "@t3tools/shared/providerDriver";
import { acknowledgeableSendCommandIds } from "../chat/pendingSends";
import { collectThreadFileReferencesByTurnId } from "@t3tools/client-runtime/state/turn-file-references";
import { QueuedMessagesChip } from "../chat/QueuedMessagesChip";
import {
  backgroundSendInterruption,
  isBackgroundHeldMessageId,
  isHeldMessageId,
  removedHeldMessageIds,
} from "@t3tools/shared/heldMessages";
import { isProjectStorageCleanupMessageId } from "@t3tools/shared/automaticMessages";
import { isSideChatSessionPreparing } from "@t3tools/client-runtime/state/thread-activity";
import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type ModelSelection,
  type ServerProvider,
  ThreadId,
  type TurnId,
  ProviderDriverKind,
  RuntimeTaskId,
} from "@t3tools/contracts";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { projectScriptCwd } from "@t3tools/shared/projectScripts";
import { isSettingsUpdatePrompt } from "@t3tools/shared/settingsPrompt";
import { useAtomValue } from "@effect/atom-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  derivePhase,
  deriveTimelineEntries,
  deriveActiveWorkStartedAt,
  deriveTaskListState,
  findPanelProposedPlan,
  findWaitingProposedPlan,
  deriveWorkLogEntries,
} from "../../session-logic";
import { proposedPlanStatus } from "@t3tools/shared/proposedPlans";
import { isAutoResumePendingWork, shouldAnnounceAgentAutoResume } from "../../agentMode";
import { isProviderTaskActive } from "../../providerTasks";
import {
  deriveDeliveredMessageIds,
  derivePromotedQueuedMessageIds,
  deriveSteeredQueuedMessageIds,
  deriveUnsentMessage,
  expandDeliveredMessageIds,
} from "../../messageDelivery";
import { ProviderTasksChip } from "../ProviderTasksChip";
import { type ChatMessage, type TurnDiffSummary } from "../../types";
import { useTurnDiffSummaries } from "../../hooks/useTurnDiffSummaries";
import {
  pendingComposerMaxHeight,
  resolveChatFooterLayout,
  resolveVisualViewportTopInRectSpace,
  shouldDockPhoneDraftComposer,
  sumPaneTopChromeHeights,
} from "../chat/mobileComposerViewport";
import { useRightPanelStore } from "../../rightPanelStore";
import { heldMessageQueue } from "../chat/heldMessageQueue";
import { queuedSendNowStore } from "../chat/queuedSendNowState";
import { type SideChatTabStatus } from "../RightPanelTabs";
import { shortcutLabelForCommand } from "../../keybindings";
import {
  LoaderCircleIcon,
  PencilIcon,
  RotateCcwIcon,
  SendHorizontalIcon,
  XIcon,
} from "lucide-react";
import { randomUUID } from "~/lib/utils";

import { stackedThreadToast, toastManager } from "../ui/toast";
import { useChatPendingRequests } from "../chat/useChatPendingRequests";
import { useChatProviderAccountSwitch } from "../chat/useChatProviderAccountSwitch";
import { useChatPushToTalk } from "../chat/useChatPushToTalk";
import { formatProviderDriverKindLabel, resolveSelectableProvider } from "../../providerModels";
import { resolveAppModelSelectionForInstance } from "../../modelSelection";
import { type ComposerImageAttachment, useComposerDraftStore } from "../../composerDraftStore";
import { useEnvironmentQuery } from "../../state/query";
import {
  primaryServerAvailableEditorsAtom,
  primaryServerKeybindingsAtom,
} from "../../state/server";
import { vcsEnvironment } from "../../state/vcs";
import { isSideChatActivelyWorking, sideChatParentActivityKey } from "../../sideChat";
import { useStartupAutoResumeStalled } from "../chat/useChatViewTimers";
import { chatActionErrorMessage } from "../chat/chatViewHelpers";
import { useProviderTasks } from "../chat/useProviderTasks";
import {
  deriveResumableAssistantMessageId,
  deriveResumableRuntimeErrorActivityId,
} from "../chat/MessagesTimeline.logic";
import {
  getProviderStatusBannerKey,
  shouldShowProviderStatusBanner,
} from "../chat/ProviderStatusBanner";
import {
  deriveProviderUsageReports,
  resolveProviderUsagePlacement,
} from "../chat/ProviderUsageBar";
import {
  deriveQueuedGrokMessageIds,
  describeQueuedMessageActionError,
  isHeldMessageStillQueued,
  wasHeldMessageDelivered,
  expireStaleQueuedMessagePromotion,
  QUEUED_MESSAGE_PROMOTION_STALE_MS,
  isThreadWorkInterruptible,
  revokeBlobPreviewUrl,
  revokeUserMessagePreviewUrls,
  settleQueuedMessagePromotion,
  shouldWriteThreadErrorToCurrentServerThread,
} from "../ChatView.logic";
import { sanitizeThreadErrorMessage } from "~/rpc/transportError";
import { Button } from "../ui/button";
import { displayAssetThumbnailUrl, useAssetUrlStates } from "../../assets/assetUrls";
import { buildVoiceTranscriptConversationContext } from "../../voiceTranscriptCorrection";
import { useDraftHeroLayoutTransition } from "../chat/useDraftHeroLayoutTransition";
import { useLocalDispatchState } from "../chat/useLocalDispatchState";
import {
  EMPTY_ACTIVITIES,
  NO_PENDING_MESSAGE_IDS,
  type ChatViewContentProps,
  type LocalThreadErrorEntry,
} from "./chatViewTypes";
import type { ChatViewThreadState } from "./useChatViewThreadState";

export function useChatViewTimelineState(
  props: ChatViewContentProps,
  threadState: ChatViewThreadState,
) {
  const {
    environmentId,
    threadId,
    onDiffPanelOpen,
    embeddedSideChat,
    chatViewRootRef,
    draftId,
    routeThreadRef,
    routeServerThreadShell,
    threadDetailLoading,
    routeThreadKey,
    refreshServerProviders,
    consumeProviderUsageReset,
    startHostRepair,
    newClaudeAccountLoginRef,
    requestProviderAccountSwitchRef,
    providerUsageRefreshRpcRef,
    providerUsageRefreshCoordinatorRef,
    removeQueuedMessage,
    sendQueuedMessageNow,
    queuedMessagePromotionPhasesRef,
    setQueuedMessagePromotionPhases,
    stopThreadSession,
    stopThreadTask,
    composerDraftTarget,
    transcriptionOwnerKey,
    activeServerThread,
    showProviderUsageBar,
    recordProviderUsage,
    settings,
    composerDraftModelState,
    setComposerDraftPrompt,
    addComposerDraftImages,
    setDraftThreadContext,
    promptRef,
    composerRef,
    optimisticUserMessages,
    optimisticUserMessagesRef,
    setLocalDraftErrorsByDraftId,
    setLocalServerErrorsByThreadKey,
    setDismissedServerErrorsByThreadKey,
    isConnecting,
    isRevertingCheckpoint,
    setHostRepairStartingErrorKey,
    setHostRepairStartedErrorKey,
    resolvePushToTalkTerminalTargetRef,
    writePushToTalkTranscriptRef,
    setThreadErrorRef,
    shouldUsePlanSidebarSheet,
    isPhonePortraitViewport,
    appVoiceCaptureEnabled,
    terminalUiLaunchContext,
    attachmentPreviewHandoffByMessageId,
    setAttachmentPreviewHandoffByMessageId,
    composerOverlayElement,
    phoneComposerFocused,
    phoneVisualViewportBottomInset,
    attachmentPreviewHandoffByMessageIdRef,
    attachmentPreviewPromotionInFlightByMessageIdRef,
    sendInFlightRef,
    terminalUiState,
    terminalMainSurfaceActive,
    isServerThread,
    activeThread,
    activeThreadKey,
    activeQueuedMessagePromotionState,
    queuedMessagePromotionInFlight,
    activeProviderAuthenticationPaused,
    threadError,
    hostRepairErrorKey,
    interactionMode,
    isLocalDraftThread,
    activeThreadId,
    activeThreadRef,
    startupResumePendingByThreadKey,
    sideChatChildShells,
    secondaryRightPanelSurface,
    diffOpen,
    activeLatestTurn,
    activeSourceProposedPlan,
    threadPlanCatalog,
    latestTurnSettled,
    activeProject,
    pendingSends,
    recoveredSendMessages,
    updateOutboxMessage,
    setRemovedOutboxIds,
    activeEnvironmentConnectionPhase,
    activeEnvironmentUnavailable,
    canQueueLocalMessage,
    logicalProjectEnvironments,
    selectedProviderByThreadId,
    threadProvider,
    lockedProvider,
    serverConfig,
    providerStatuses,
    activeSessionProviderDriver,
  } = threadState;

  const sideChatStatusByThreadId = useMemo(() => {
    const statusByThreadId = new Map<string, SideChatTabStatus>();
    for (const thread of sideChatChildShells) {
      const instanceId = thread.session?.providerInstanceId ?? thread.modelSelection.instanceId;
      const provider = providerStatuses.find((entry) => entry.instanceId === instanceId) ?? null;
      const persistedProviderName = thread.session?.providerName?.trim() || null;
      statusByThreadId.set(thread.id, {
        hasConversation: thread.latestUserMessageAt !== null,
        ...(thread.previousTitles && thread.previousTitles.length > 0
          ? { previousTitles: thread.previousTitles }
          : {}),
        isWorking:
          isSideChatActivelyWorking(thread) ||
          // Server-reported queued work (continuations, resumes) counts as
          // working; the local marker only bridges dispatch on older servers.
          isAutoResumePendingWork(thread.pendingWork) ||
          startupResumePendingByThreadKey[
            sideChatParentActivityKey(thread.environmentId, thread.id)
          ] !== undefined,
        provider: provider
          ? {
              driverKind: provider.driver,
              displayName: provider.displayName ?? String(provider.driver),
              ...(provider.accentColor !== undefined ? { accentColor: provider.accentColor } : {}),
            }
          : persistedProviderName === null
            ? null
            : {
                driverKind: ProviderDriverKind.make(persistedProviderName),
                displayName: persistedProviderName,
              },
      });
    }
    return statusByThreadId;
  }, [providerStatuses, sideChatChildShells, startupResumePendingByThreadKey]);
  useLayoutEffect(() => {
    providerUsageRefreshRpcRef.current = async (instanceId) => {
      const result = await refreshServerProviders({
        environmentId,
        input: { instanceId },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          console.warn("Failed to refresh provider usage", {
            operation: "refresh-provider-usage",
            environmentId,
            providerInstanceId: instanceId,
            error: chatActionErrorMessage(squashAtomCommandFailure(result)),
          });
        }
        throw new Error("Provider usage refresh failed.");
      }
      for (const report of Object.values(
        deriveProviderUsageReports(result.value.providers, [], environmentId),
      )) {
        recordProviderUsage(report);
      }
    };
  }, [environmentId, recordProviderUsage, refreshServerProviders]);
  const refreshProviderUsage = useCallback(async (provider: ServerProvider) => {
    const request = providerUsageRefreshCoordinatorRef.current.request(provider);
    if (request === null) {
      throw new Error("Sign in to this enabled provider before refreshing usage.");
    }
    await request;
  }, []);
  const redeemProviderUsageReset = useCallback(
    async (provider: ServerProvider, creditId: string | undefined, idempotencyKey: string) => {
      const result = await consumeProviderUsageReset({
        environmentId,
        input: {
          instanceId: provider.instanceId,
          idempotencyKey,
          ...(creditId ? { creditId } : {}),
        },
      });
      if (result._tag === "Failure") {
        throw squashAtomCommandFailure(result);
      }
      for (const report of Object.values(
        deriveProviderUsageReports(result.value.providers, [], environmentId),
      )) {
        recordProviderUsage(report);
      }
      return result.value.outcome;
    },
    [consumeProviderUsageReset, environmentId, recordProviderUsage],
  );
  const unlockedSelectedProvider = resolveSelectableProvider(
    providerStatuses,
    selectedProviderByThreadId ?? threadProvider,
  );
  const selectedProvider: ProviderDriverKind = lockedProvider ?? unlockedSelectedProvider;
  // Claude and Codex pass an answer's text through to the model; other
  // providers match answers to option labels, which an added note would break.
  const askFewerQuestionsAvailable =
    selectedProvider === "claudeAgent" || selectedProvider === "codex";
  // Prefer an instance-id match so a custom provider instance surfaces its
  // own model and usage instead of collapsing into the default driver bucket.
  const selectedProviderInstanceId =
    providerStatuses.find((status) => status.instanceId === selectedProviderByThreadId)
      ?.instanceId ?? null;
  const activeProviderInstanceId =
    selectedProviderInstanceId ??
    activeThread?.session?.providerInstanceId ??
    activeThread?.modelSelection.instanceId ??
    activeProject?.defaultModelSelection?.instanceId ??
    null;
  const providerUsageModelSelection = useMemo<ModelSelection | null>(() => {
    const instanceId =
      activeProviderInstanceId ??
      settings.textGenerationModelSelection?.instanceId ??
      defaultInstanceIdForDriver(selectedProvider);
    const candidates = [
      composerDraftModelState.modelSelectionByProvider[instanceId],
      activeThread?.modelSelection,
      activeProject?.defaultModelSelection,
      settings.textGenerationModelSelection,
    ];
    const candidate = candidates.find((selection) => selection?.instanceId === instanceId) ?? null;
    const model = resolveAppModelSelectionForInstance(
      instanceId,
      settings,
      providerStatuses,
      candidate?.model ?? null,
    );
    return model ? { instanceId, model } : null;
  }, [
    activeProject?.defaultModelSelection,
    activeProviderInstanceId,
    activeThread?.modelSelection,
    composerDraftModelState.modelSelectionByProvider,
    providerStatuses,
    selectedProvider,
    settings,
  ]);
  const phase = isSideChatSessionPreparing(activeThread)
    ? "ready"
    : derivePhase(activeThread?.session ?? null);
  const isThreadInterruptible = isThreadWorkInterruptible({
    phase,
    pendingWork: routeServerThreadShell?.pendingWork,
  });
  const threadActivities = activeThread?.activities ?? EMPTY_ACTIVITIES;
  const contextCompactionActivityCount = useMemo(
    () => threadActivities.filter((activity) => activity.kind === "context-compaction").length,
    [threadActivities],
  );
  const [isCompactAndContinueBusy, setIsCompactAndContinueBusy] = useState(false);
  const [compactionOperationStage, setCompactionOperationStage] = useState<
    "compacting" | "continuing" | null
  >(null);
  const compactAndContinueInFlightRef = useRef(false);
  const resumeIncompleteTurnInFlightRef = useRef(false);
  const [isResumeIncompleteTurnBusy, setIsResumeIncompleteTurnBusy] = useState(false);
  const [isApplyingComposerSettings, setIsApplyingComposerSettings] = useState(false);
  const [interruptRequestedThreadKey, setInterruptRequestedThreadKey] = useState<string | null>(
    null,
  );
  const isInterrupting = isThreadInterruptible && interruptRequestedThreadKey === activeThreadKey;
  useEffect(() => {
    if (!isThreadInterruptible && interruptRequestedThreadKey !== null) {
      setInterruptRequestedThreadKey(null);
    }
  }, [interruptRequestedThreadKey, isThreadInterruptible]);
  // The latch above disables Stop for as long as the thread still reads
  // "running" — which is correct while an interrupt is genuinely in flight, and
  // a trap when it is not. If the interrupt itself is lost (server restart,
  // dropped command, an adapter that never answers), the button stays disabled
  // against a turn nobody can kill and the only escape is reloading the app.
  // Re-arm after the server's own stop budget (2s cooperative + 10s forced) has
  // elapsed, so a second press is always possible.
  const INTERRUPT_REARM_MS = 15_000;
  useEffect(() => {
    if (interruptRequestedThreadKey === null) return;
    const timer = setTimeout(() => setInterruptRequestedThreadKey(null), INTERRUPT_REARM_MS);
    return () => clearTimeout(timer);
  }, [interruptRequestedThreadKey]);
  const resumableAssistantMessageId = useMemo(
    () =>
      deriveResumableAssistantMessageId({
        messages: activeThread?.messages ?? [],
        latestTurn: activeLatestTurn,
        session: activeThread?.session ?? null,
      }),
    [activeLatestTurn, activeThread?.messages, activeThread?.session],
  );
  const compactionCompletionWaiterRef = useRef<{
    readonly threadKey: string;
    readonly baselineActivityCount: number;
    readonly baselineTurnId: TurnId | null;
    settled: boolean;
    readonly resolve: () => void;
    readonly reject: (error: Error) => void;
  } | null>(null);
  const workLogEntries = useMemo(() => deriveWorkLogEntries(threadActivities), [threadActivities]);
  const receiptedMessageIds = useMemo(
    () => deriveDeliveredMessageIds(threadActivities),
    [threadActivities],
  );
  const requestedProviderInstanceId = activeThread?.modelSelection.instanceId ?? null;
  const deliveryProvider = useMemo(() => {
    const provider = providerStatuses.find(
      (status) => status.instanceId === activeProviderInstanceId,
    );
    const driver = provider?.driver ?? selectedProvider;
    // While a provider switch is being applied the live session still belongs
    // to the old provider, so the thread's own selection — not the session —
    // names the one the queued send is starting.
    const requested = providerStatuses.find(
      (status) => status.instanceId === requestedProviderInstanceId,
    );
    return {
      name: provider?.displayName?.trim() || formatProviderDriverKindLabel(driver),
      requestedName:
        requested?.displayName?.trim() ||
        formatProviderDriverKindLabel(requested?.driver ?? driver),
      receiptsExpected:
        driver === "codex" ||
        driver === "claudeAgent" ||
        driver === "grok" ||
        driver === "opencode",
    };
  }, [activeProviderInstanceId, providerStatuses, requestedProviderInstanceId, selectedProvider]);
  const {
    pendingApprovals,
    pendingUserInputs,
    respondingRequestIds,
    respondingUserInputRequestIds,
    activePendingUserInput,
    activePendingDraftAnswers,
    activePendingQuestionIndex,
    activePendingProgress,
    activePendingResolvedAnswers,
    activePendingIsResponding,
    onRespondToApproval,
    onRespondToUserInput,
    onSelectActivePendingUserInputOption,
    onChangeActivePendingUserInputCustomAnswer,
    onAdvanceActivePendingUserInput,
    onPreviousActivePendingUserInputQuestion,
  } = useChatPendingRequests({
    environmentId,
    activeThreadId,
    activeLatestTurnId: activeLatestTurn?.turnId ?? null,
    threadActivities,
    interactionMode,
    askFewerQuestionsAvailable,
    serverAnswersForAgentMode: serverConfig?.environment.capabilities.agentModeAnswers === true,
    activeEnvironmentConnectionPhase,
    promptRef,
    composerRef,
    setThreadErrorRef,
  });
  const { providerTasks, dismissProviderTasks } = useProviderTasks({
    activities: threadActivities,
    sessionStatus: activeThread?.session?.status,
    sessionUpdatedAt: activeThread?.session?.updatedAt,
  });
  const onStopProviderTask = useCallback(
    (taskId: string) => {
      if (!activeThreadId) return;
      void stopThreadTask({
        environmentId,
        input: { threadId: activeThreadId, taskId: RuntimeTaskId.make(taskId) },
      });
    },
    [activeThreadId, environmentId, stopThreadTask],
  );
  const providerTasksChip =
    providerTasks.length === 0 ? null : (
      <ProviderTasksChip onStopTask={onStopProviderTask} tasks={providerTasks} />
    );
  // The plan this thread is waiting on: its newest plan while still open, in
  // any mode (an agent can propose one outside Plan mode). Older plans are
  // history and never come back here. Rule: @t3tools/shared/proposedPlans.
  const activeProposedPlan = useMemo(
    () => (latestTurnSettled ? findWaitingProposedPlan(activeThread?.proposedPlans ?? []) : null),
    [activeThread?.proposedPlans, latestTurnSettled],
  );
  const panelProposedPlan = useMemo(
    () =>
      findPanelProposedPlan({
        threads: threadPlanCatalog,
        threadId: activeThread?.id ?? null,
        sourceProposedPlan: activeSourceProposedPlan,
      }),
    [activeSourceProposedPlan, activeThread?.id, threadPlanCatalog],
  );
  const taskList = useMemo(
    () => deriveTaskListState(threadActivities, activeThread?.proposedPlans ?? []),
    [activeThread?.proposedPlans, threadActivities],
  );
  const proposedPlanStatuses = useMemo(() => {
    const plans = activeThread?.proposedPlans ?? [];
    return new Map(plans.map((plan) => [plan.id, proposedPlanStatus(plan, plans)]));
  }, [activeThread?.proposedPlans]);
  const proposedPlanMarkdowns = useMemo(
    () => new Set((activeThread?.proposedPlans ?? []).map((plan) => plan.planMarkdown.trim())),
    [activeThread?.proposedPlans],
  );
  const planSidebarLabel = panelProposedPlan || interactionMode === "plan" ? "Plan" : "Tasks";
  const showPlanFollowUpPrompt =
    pendingUserInputs.length === 0 && latestTurnSettled && activeProposedPlan !== null;
  const activePendingApproval = pendingApprovals[0] ?? null;
  const hasPendingComposerCard = activePendingApproval !== null || pendingUserInputs.length > 0;
  const hasFocusedPhonePendingAnswer =
    isPhonePortraitViewport && phoneComposerFocused && activePendingUserInput !== null;
  useLayoutEffect(() => {
    const pane = composerOverlayElement?.parentElement;
    if ((!isPhonePortraitViewport && !hasPendingComposerCard) || !composerOverlayElement || !pane) {
      composerOverlayElement?.style.removeProperty("--phone-pending-composer-max-height");
      return;
    }

    const viewport = window.visualViewport;
    let pendingFrame: number | null = null;
    const measurePaneTopChrome = () => {
      const siblings = Array.from(pane.children).flatMap((child) => {
        if (!(child instanceof HTMLElement)) return [];
        const style = window.getComputedStyle(child);
        return [
          {
            height: child.getBoundingClientRect().height,
            marginTop: Number.parseFloat(style.marginTop) || 0,
            marginBottom: Number.parseFloat(style.marginBottom) || 0,
            isFooter: child === composerOverlayElement,
            isFlexible: child.hasAttribute("data-chat-pane-flexible"),
            isOutOfFlow:
              style.position === "absolute" ||
              style.position === "fixed" ||
              style.display === "none",
          },
        ];
      });
      return sumPaneTopChromeHeights(siblings);
    };

    const update = () => {
      pendingFrame = null;
      const surface = composerOverlayElement.querySelector("[data-chat-composer-surface]");
      if (!surface) return;
      const paneRect = pane.getBoundingClientRect();
      if (paneRect.height <= 0) return;
      const viewportTop = resolveVisualViewportTopInRectSpace({
        visualViewportOffsetTop: viewport?.offsetTop ?? 0,
        documentTop: document.documentElement.getBoundingClientRect().top,
        scrollY: window.scrollY,
      });
      const height = pendingComposerMaxHeight({
        paneTop: paneRect.top,
        paneBottom: paneRect.bottom,
        viewportTop,
        viewportBottom: viewportTop + (viewport?.height ?? window.innerHeight),
        paneTopChromeHeight: measurePaneTopChrome(),
        footerChromeHeight:
          composerOverlayElement.getBoundingClientRect().height -
          surface.getBoundingClientRect().height,
        prioritizeFocusedAnswer: hasFocusedPhonePendingAnswer,
      });
      const property = "--phone-pending-composer-max-height";
      const value = `${height}px`;
      if (composerOverlayElement.style.getPropertyValue(property) !== value) {
        composerOverlayElement.style.setProperty(property, value);
      }
    };
    const scheduleUpdate = () => {
      if (pendingFrame !== null) return;
      pendingFrame = window.requestAnimationFrame(update);
    };

    const observer = new ResizeObserver(scheduleUpdate);
    const observePaneChildren = () => {
      observer.disconnect();
      observer.observe(pane);
      observer.observe(composerOverlayElement);
      for (const child of Array.from(pane.children)) {
        if (
          child instanceof HTMLElement &&
          child !== composerOverlayElement &&
          !child.hasAttribute("data-chat-pane-flexible")
        ) {
          observer.observe(child);
        }
      }
    };

    observePaneChildren();
    update();
    const mutationObserver =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => {
            observePaneChildren();
            scheduleUpdate();
          })
        : null;
    mutationObserver?.observe(pane, { childList: true });
    viewport?.addEventListener("resize", scheduleUpdate);
    viewport?.addEventListener("scroll", scheduleUpdate);
    window.addEventListener("resize", scheduleUpdate);
    window.addEventListener("scroll", scheduleUpdate, { passive: true });
    return () => {
      if (pendingFrame !== null) window.cancelAnimationFrame(pendingFrame);
      observer.disconnect();
      mutationObserver?.disconnect();
      viewport?.removeEventListener("resize", scheduleUpdate);
      viewport?.removeEventListener("scroll", scheduleUpdate);
      window.removeEventListener("resize", scheduleUpdate);
      window.removeEventListener("scroll", scheduleUpdate);
      composerOverlayElement.style.removeProperty("--phone-pending-composer-max-height");
    };
  }, [
    composerOverlayElement,
    hasFocusedPhonePendingAnswer,
    hasPendingComposerCard,
    isPhonePortraitViewport,
  ]);
  const {
    beginLocalDispatch,
    resetLocalDispatch,
    localDispatchStartedAt,
    isPreparingWorktree,
    isSendBusy,
  } = useLocalDispatchState({
    activeThread,
    activeLatestTurn,
    phase,
    activePendingApproval: activePendingApproval?.requestId ?? null,
    activePendingUserInput: activePendingUserInput?.requestId ?? null,
    threadError,
  });
  // "connecting" covers the provider session cold-start a queued delivery
  // triggers (spawn → resume → turn/start, tens of seconds): without it the
  // thread looked completely idle while a just-sent message was being
  // delivered. It must NOT gate onSend — sends during cold-start queue
  // durably and steer in once the turn is live.
  const isWorking =
    phase === "running" ||
    phase === "connecting" ||
    isSendBusy ||
    isConnecting ||
    isRevertingCheckpoint;

  const activeWorkStartedAt = deriveActiveWorkStartedAt(
    activeLatestTurn,
    activeThread?.session ?? null,
    localDispatchStartedAt,
  );
  useEffect(() => {
    attachmentPreviewHandoffByMessageIdRef.current = attachmentPreviewHandoffByMessageId;
  }, [attachmentPreviewHandoffByMessageId]);
  const clearAttachmentPreviewHandoff = useCallback(
    (messageId: MessageId, previewUrls?: ReadonlyArray<string>) => {
      delete attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId];
      const currentPreviewUrls =
        previewUrls ?? attachmentPreviewHandoffByMessageIdRef.current[messageId] ?? [];
      setAttachmentPreviewHandoffByMessageId((existing) => {
        if (!(messageId in existing)) {
          return existing;
        }
        const next = { ...existing };
        delete next[messageId];
        attachmentPreviewHandoffByMessageIdRef.current = next;
        return next;
      });
      for (const previewUrl of currentPreviewUrls) {
        revokeBlobPreviewUrl(previewUrl);
      }
    },
    [],
  );
  const clearAttachmentPreviewHandoffs = useCallback(() => {
    attachmentPreviewPromotionInFlightByMessageIdRef.current = {};
    for (const previewUrls of Object.values(attachmentPreviewHandoffByMessageIdRef.current)) {
      for (const previewUrl of previewUrls) {
        revokeBlobPreviewUrl(previewUrl);
      }
    }
    attachmentPreviewHandoffByMessageIdRef.current = {};
    setAttachmentPreviewHandoffByMessageId({});
  }, []);
  useEffect(() => {
    return () => {
      clearAttachmentPreviewHandoffs();
      for (const message of optimisticUserMessagesRef.current) {
        revokeUserMessagePreviewUrls(message);
      }
    };
  }, [clearAttachmentPreviewHandoffs]);
  const handoffAttachmentPreviews = useCallback((messageId: MessageId, previewUrls: string[]) => {
    if (previewUrls.length === 0) return;

    const previousPreviewUrls = attachmentPreviewHandoffByMessageIdRef.current[messageId] ?? [];
    const nextPreviewUrlSet = new Set(previewUrls);
    for (const previewUrl of previousPreviewUrls) {
      if (!nextPreviewUrlSet.has(previewUrl)) {
        revokeBlobPreviewUrl(previewUrl);
      }
    }
    setAttachmentPreviewHandoffByMessageId((existing) => {
      const next = {
        ...existing,
        [messageId]: previewUrls,
      };
      attachmentPreviewHandoffByMessageIdRef.current = next;
      return next;
    });
  }, []);
  const serverMessages = activeThread?.messages;
  const serverAttachmentIds = useMemo(() => {
    const attachmentIds = new Set<string>();
    for (const message of serverMessages ?? []) {
      for (const attachment of message.attachments ?? []) {
        attachmentIds.add(attachment.id);
      }
    }
    return [...attachmentIds];
  }, [serverMessages]);
  const serverAttachmentResources = useMemo(
    () =>
      serverAttachmentIds.map((attachmentId) => ({
        _tag: "attachment" as const,
        attachmentId,
      })),
    [serverAttachmentIds],
  );
  const serverAttachmentStates = useAssetUrlStates(environmentId, serverAttachmentResources);
  const serverAttachmentStateById = useMemo(
    () =>
      new Map(
        serverAttachmentIds.flatMap((attachmentId, index) => {
          const state = serverAttachmentStates[index];
          return state ? [[attachmentId, state] as const] : [];
        }),
      ),
    [serverAttachmentIds, serverAttachmentStates],
  );
  // A queued message handed to a turn stays "sent" only while that turn runs.
  const steerTargetTurnId =
    activeThread?.session?.status === "running"
      ? (activeThread.session.activeTurnId ?? null)
      : null;
  const displayServerMessages = useMemo<ReadonlyArray<ChatMessage>>(() => {
    if (!serverMessages) return [];
    // A held (queued) message lives in the queue panel until its delivery is
    // receipted or promoted into a turn; rendering it in the timeline too made
    // it read as sent twice. Cancelled ones never reach the timeline at all.
    const deliveredHeld = new Set([
      ...receiptedMessageIds,
      ...derivePromotedQueuedMessageIds(threadActivities),
      ...deriveSteeredQueuedMessageIds(threadActivities, steerTargetTurnId),
    ]);
    return serverMessages
      .filter(
        (message) =>
          !isHeldMessageId(message.id) ||
          // A delivered held message belongs in the timeline like any other.
          // When this only consulted the receipt sets, one whose receipt aged
          // out of the activity window was shown in neither place and simply
          // vanished from the conversation.
          wasHeldMessageDelivered({ message, deliveredMessageIds: deliveredHeld }),
      )
      .map((message) => {
        if (!message.attachments || message.attachments.length === 0) {
          return message;
        }
        return {
          ...message,
          attachments: message.attachments.map((attachment) => {
            const state = serverAttachmentStateById.get(attachment.id);
            if (state?._tag === "Success") {
              return { ...attachment, previewUrl: state.url };
            }
            if (state?._tag === "Failure" && state.notFound && attachment.type === "image") {
              return { ...attachment, previewUnavailable: true };
            }
            return attachment;
          }),
        };
      });
  }, [
    serverAttachmentStateById,
    serverMessages,
    receiptedMessageIds,
    steerTargetTurnId,
    threadActivities,
  ]);
  const voiceTranscriptConversationContext = useMemo(
    () => buildVoiceTranscriptConversationContext(serverMessages ?? []),
    [serverMessages],
  );
  const {
    visiblePushToTalkStatus,
    visiblePushToTalkLabel,
    readyVoiceTranscriptionTask,
    pushToTalkEnabledRef,
    pushToTalkToggleRef,
    pushToTalkCancelRef,
    voiceNoteStream,
  } = useChatPushToTalk({
    environmentId,
    transcriptionOwnerKey,
    composerDraftTarget,
    embeddedSideChat,
    appVoiceCaptureEnabled,
    activeProject,
    activeThread,
    activeProviderAuthenticationPaused,
    isRevertingCheckpoint,
    isSendBusy,
    isConnecting,
    threadDetailLoading,
    activeEnvironmentUnavailable,
    canQueueLocalMessage,
    pendingUserInputCount: pendingUserInputs.length,
    sendInFlightRef,
    chatViewRootRef,
    composerRef,
    voiceTranscriptCorrectionEnabled: settings.voiceTranscriptionCorrectionEnabled,
    voiceTranscriptCorrectionModelSelection:
      settings.voiceTranscriptionCorrectionModelSelection ?? settings.textGenerationModelSelection,
    voiceTranscriptConversationContext,
    resolveTerminalTargetRef: resolvePushToTalkTerminalTargetRef,
    writeTranscriptToTerminalRef: writePushToTalkTranscriptRef,
  });
  useEffect(() => {
    if (typeof Image === "undefined" || displayServerMessages.length === 0) {
      return;
    }

    const cleanups: Array<() => void> = [];
    const userMessagesById = new Map<string, ChatMessage>(
      displayServerMessages
        .filter((message) => message.role === "user")
        .map((message) => [String(message.id), message] as const),
    );

    for (const [messageId, handoffPreviewUrls] of Object.entries(
      attachmentPreviewHandoffByMessageId,
    )) {
      if (attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId]) {
        continue;
      }

      const serverMessage = userMessagesById.get(messageId);
      if (!serverMessage?.attachments || serverMessage.attachments.length === 0) {
        continue;
      }

      // The same smaller copy the message's tiles show, so it is fetched once.
      const serverPreviewUrls = serverMessage.attachments.flatMap((attachment) =>
        attachment.type === "image" && attachment.previewUrl
          ? [displayAssetThumbnailUrl(attachment.previewUrl, "bubble")]
          : [],
      );
      if (
        serverPreviewUrls.length === 0 ||
        serverPreviewUrls.length !== handoffPreviewUrls.length ||
        serverPreviewUrls.some((previewUrl) => previewUrl.startsWith("blob:"))
      ) {
        continue;
      }

      attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId] = true;

      let cancelled = false;
      const imageInstances: HTMLImageElement[] = [];

      const preloadServerPreviews = Promise.all(
        serverPreviewUrls.map(
          (previewUrl) =>
            new Promise<void>((resolve, reject) => {
              const image = new Image();
              imageInstances.push(image);
              const handleLoad = () => resolve();
              const handleError = () =>
                reject(new Error(`Failed to load server preview for ${messageId}.`));
              image.addEventListener("load", handleLoad, { once: true });
              image.addEventListener("error", handleError, { once: true });
              image.src = previewUrl;
            }),
        ),
      );

      void preloadServerPreviews
        .then(() => {
          if (cancelled) {
            return;
          }
          clearAttachmentPreviewHandoff(messageId as MessageId, handoffPreviewUrls);
        })
        .catch(() => {
          if (!cancelled) {
            delete attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId];
          }
        });

      cleanups.push(() => {
        cancelled = true;
        delete attachmentPreviewPromotionInFlightByMessageIdRef.current[messageId];
        for (const image of imageInstances) {
          image.src = "";
        }
      });
    }

    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  }, [attachmentPreviewHandoffByMessageId, clearAttachmentPreviewHandoff, displayServerMessages]);
  useEffect(() => {
    // A removal receipt also proves the server stored the message, and outlasts
    // the message window of a long thread.
    const storedMessageIds = new Set<string>([
      ...(serverMessages ?? []).map((message) => message.id),
      ...removedHeldMessageIds(threadActivities),
    ]);
    for (const commandId of acknowledgeableSendCommandIds(pendingSends, storedMessageIds)) {
      void updateOutboxMessage({
        environmentId,
        input: { threadId, commandId, action: "acknowledge" },
      });
    }
  }, [
    pendingSends,
    serverMessages,
    threadActivities,
    environmentId,
    threadId,
    updateOutboxMessage,
  ]);
  const timelineMessages = useMemo(() => {
    const messages = displayServerMessages;
    const serverMessagesWithPreviewHandoff =
      Object.keys(attachmentPreviewHandoffByMessageId).length === 0
        ? messages
        : // Spread only fires for the few messages that actually changed;
          // unchanged ones early-return their original reference.
          // In-place mutation would break React's immutable state contract.
          messages.map((message) => {
            if (
              message.role !== "user" ||
              !message.attachments ||
              message.attachments.length === 0
            ) {
              return message;
            }
            const handoffPreviewUrls = attachmentPreviewHandoffByMessageId[message.id];
            if (!handoffPreviewUrls || handoffPreviewUrls.length === 0) {
              return message;
            }

            let changed = false;
            let imageIndex = 0;
            const attachments = message.attachments.map((attachment) => {
              if (attachment.type !== "image") {
                return attachment;
              }
              const handoffPreviewUrl = handoffPreviewUrls[imageIndex];
              imageIndex += 1;
              if (!handoffPreviewUrl || attachment.previewUrl === handoffPreviewUrl) {
                return attachment;
              }
              changed = true;
              return {
                ...attachment,
                previewUrl: handoffPreviewUrl,
              };
            });

            return changed ? { ...message, attachments } : message;
          });

    const localMessages = [
      ...recoveredSendMessages,
      ...optimisticUserMessages.filter(
        (message) =>
          !pendingSends.some(
            (entry) =>
              entry.command.type === "thread.turn.start" &&
              entry.command.message.messageId === message.id,
          ),
      ),
    ];
    if (localMessages.length === 0) return serverMessagesWithPreviewHandoff;
    const serverIds = new Set(serverMessagesWithPreviewHandoff.map((message) => message.id));
    const pendingMessages = localMessages.filter((message) => !serverIds.has(message.id));
    if (pendingMessages.length === 0) {
      return serverMessagesWithPreviewHandoff;
    }
    return [...serverMessagesWithPreviewHandoff, ...pendingMessages];
  }, [
    attachmentPreviewHandoffByMessageId,
    displayServerMessages,
    optimisticUserMessages,
    recoveredSendMessages,
    pendingSends,
  ]);
  // The server exposes its own decision now: `pendingWork` on the thread shell
  // is projected straight from thread_work_obligations, so the agent chip and
  // the startup spinner assert queued work exactly while the scheduler holds
  // it. The old text heuristic (shouldShowAgentAutoResumePending) that guessed
  // the projector's continuation gate from the final reply is gone with it.
  const serverPendingWork = routeServerThreadShell?.pendingWork;
  const agentAutoResumePending =
    !activeProviderAuthenticationPaused &&
    isAutoResumePendingWork(serverPendingWork, "agent-continuation");
  const startupAutoResumeStartedAt =
    activeThreadKey === null ? null : (startupResumePendingByThreadKey[activeThreadKey] ?? null);
  // The local marker bridges this client's own resume dispatch until the
  // server echoes the obligation — and is the only signal at all against
  // servers that predate `pendingWork`. It stays bounded by the 90s stall
  // deadline: on an old server nothing else ever clears it when the dispatch
  // is swallowed, and an indefinite spinner reads as progress. Past the
  // deadline we stop claiming it, which reveals the Resume control the user
  // can actually act on.
  const startupAutoResumeStalled = useStartupAutoResumeStalled(startupAutoResumeStartedAt);
  const serverStartupAutoResumePending = isAutoResumePendingWork(
    serverPendingWork,
    "startup-resume",
  );
  const startupAutoResumePending =
    serverStartupAutoResumePending ||
    (startupAutoResumeStartedAt !== null && !startupAutoResumeStalled);
  // A turn that is actually running outranks any queued work. The scheduler
  // surfaces a queued successor over the executing obligation, so a startup
  // resume parked behind a live turn stays pending for that turn's whole
  // duration — claiming "Auto-resuming thread" over it describes work that is
  // waiting, not the work on screen, and backdates the elapsed clock to when
  // the resume was queued rather than when this turn began.
  const visibleStartupAutoResumePending =
    startupAutoResumePending && !activeProviderAuthenticationPaused && !isWorking;
  // A backgrounded task keeps running after the turn that launched it ends —
  // that is the point of backgrounding one — and the harness re-invokes the
  // agent when it exits. The server knows this and parks the continuation
  // (`agentContinuationShouldAwaitBackgroundTask`), but it parks it in
  // `sleeping`, and the projected pendingWork carries only kind/state/since
  // with no reason, so the client cannot tell "waiting on a task" from "about
  // to resume" and announced an imminent resume for as long as the task ran.
  // The task list is right here, so read it rather than guess.
  const runningBackgroundTasks = useMemo(
    () => providerTasks.filter((task) => isProviderTaskActive(task)),
    [providerTasks],
  );
  const hasRunningBackgroundTask = runningBackgroundTasks.length > 0;
  const backgroundInterruptionFor = useCallback(
    (selection: ModelSelection, text: string) => {
      const session = activeThread?.session;
      const provider = providerStatuses.find(
        (entry) => entry.instanceId === session?.providerInstanceId,
      );
      return backgroundSendInterruption({
        hasRunningBackgroundTask,
        turnRunning: session?.status === "running" && session.activeTurnId !== null,
        providerDriver: activeSessionProviderDriver,
        supportsLiveSteering: provider?.supportsLiveSteering,
        replacesSession:
          session != null &&
          session.status !== "stopped" &&
          (isSettingsUpdatePrompt(text) ||
            selection.instanceId !==
              (session.providerInstanceId ?? activeThread?.modelSelection.instanceId) ||
            (provider?.requiresNewThreadForModelChange === true &&
              selection.model !== activeThread?.modelSelection.model)),
      });
    },
    [
      activeSessionProviderDriver,
      activeThread?.modelSelection,
      activeThread?.session,
      hasRunningBackgroundTask,
      providerStatuses,
    ],
  );
  const heldMessages = heldMessageQueue.store((state) => state.messages);
  const removedQueueIds = removedHeldMessageIds(threadActivities);
  const sentQueueIds = new Set([
    ...receiptedMessageIds,
    ...derivePromotedQueuedMessageIds(threadActivities),
    // Handed to the running turn: it shows as sent in the chat (one check
    // until the agent reads it), as it already does after a reload.
    ...deriveSteeredQueuedMessageIds(threadActivities, steerTargetTurnId),
  ]);
  const serverHeldMessages = (serverMessages ?? []).filter(
    (message) =>
      isHeldMessageId(message.id) &&
      isHeldMessageStillQueued({
        message,
        removedMessageIds: removedQueueIds,
        settledMessageIds: sentQueueIds,
      }),
  );
  const threadHeldMessages = [
    ...heldMessages.filter((message) => message.threadKey === activeThreadKey),
    ...serverHeldMessages.map((message) => ({
      id: message.id,
      text: message.text,
      attachmentCount: message.attachments?.length ?? 0,
      status: "queued" as const,
      error: undefined,
    })),
  ];
  // Show the sender where a queued message went without opening the popover
  // in every chat a storage cleanup request was sent to.
  const queuedCount = threadHeldMessages.filter(
    (message) => !isProjectStorageCleanupMessageId(message.id),
  ).length;
  const queuedSeenRef = useRef({ threadKey: activeThreadKey, count: queuedCount });
  const [queuedReveal, setQueuedReveal] = useState<{
    readonly threadKey: string | null;
    readonly seq: number;
  }>({ threadKey: null, seq: 0 });
  useEffect(() => {
    const seen = queuedSeenRef.current;
    queuedSeenRef.current = { threadKey: activeThreadKey, count: queuedCount };
    if (seen.threadKey !== activeThreadKey) {
      setQueuedReveal({ threadKey: null, seq: 0 });
      return;
    }
    if (queuedCount <= seen.count) return;
    setQueuedReveal((current) => ({
      threadKey: activeThreadKey,
      seq: current.threadKey === activeThreadKey ? current.seq + 1 : 1,
    }));
  }, [activeThreadKey, queuedCount]);
  const removeHeldMessage = async (id: string, edit = false) => {
    const message = serverHeldMessages.find((entry) => entry.id === id);
    if (!message) return edit ? heldMessageQueue.edit(id) : heldMessageQueue.remove(id);
    // Edit gathers what it needs, asks the server to take the message back, and
    // only then fills the composer. Filling it first left the words both in the
    // composer and with the agent whenever the server had already handed the
    // message to the running turn and refused.
    const restoredImages: Array<{ readonly previewUrl: string }> = [];
    try {
      const images =
        edit && activeThreadRef
          ? await Promise.all(
              (message.attachments ?? []).map(async (attachment) => {
                const state = serverAttachmentStateById.get(attachment.id);
                if (state?._tag === "Failure") {
                  throw new Error(
                    "Could not restore attachment. The queued message is still saved.",
                  );
                }
                const url = state?._tag === "Success" ? state.url : null;
                if (!url) throw new Error("Attachment is still loading. Please try again.");
                const response = await fetch(url);
                if (!response.ok)
                  throw new Error(
                    "Could not restore attachment. The queued message is still saved.",
                  );
                const blob = await response.blob();
                const image = {
                  ...attachment,
                  previewUrl: URL.createObjectURL(blob),
                  file: new File([blob], attachment.name, { type: attachment.mimeType }),
                };
                restoredImages.push(image);
                return image;
              }),
            )
          : [];
      const result = await removeQueuedMessage({
        environmentId,
        input: { threadId, messageId: message.id },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      if (edit && activeThreadRef) {
        const current = useComposerDraftStore.getState().getComposerDraft(activeThreadRef);
        setComposerDraftPrompt(
          activeThreadRef,
          [current?.prompt, message.text].filter(Boolean).join("\n\n"),
        );
        addComposerDraftImages(activeThreadRef, images);
      }
      queuedSendNowStore.clear(id);
      // A cancel that worked retires whatever the last one said, so a failure
      // from before this one succeeded stops sitting on the thread.
      setThreadError(threadId, null);
    } catch (error) {
      for (const image of restoredImages) URL.revokeObjectURL(image.previewUrl);
      setThreadError(threadId, describeQueuedMessageActionError(error));
    }
  };
  // Ids whose force-send / send-again request is in flight. Survives popover
  // close, rerenders, and thread switches until the message leaves the queue
  // (or the stale timeout fires), preventing rapid repeat clicks while showing
  // a live loading indicator.
  const queuedSendNowEntries = queuedSendNowStore.store((state) => state.entries);
  const sendingNowIdSet = useMemo(() => {
    const ids = new Set<string>();
    if (activeThreadKey === null) return ids;
    for (const entry of Object.values(queuedSendNowEntries)) {
      if (entry.threadKey === activeThreadKey) ids.add(entry.messageId);
    }
    return ids;
  }, [activeThreadKey, queuedSendNowEntries]);
  const sendHeldMessageNow = async (
    id: string,
    failureMessage = "Could not send the queued message now.",
    timeoutMessage = "Queued message didn't send in time. Try Send now again, or press Stop first.",
  ) => {
    if (!activeThread || activeThreadKey === null) return;
    const localHeld = heldMessages.find((entry) => entry.id === id);
    if (localHeld) {
      if (localHeld.status === "failed") heldMessageQueue.retry(id);
      return;
    }
    if (!queuedSendNowStore.begin({ threadKey: activeThreadKey, messageId: id, timeoutMessage })) {
      return;
    }
    try {
      const result = await sendQueuedMessageNow({
        environmentId,
        input: { threadId, messageId: MessageId.make(id) },
      });
      if (result._tag === "Failure") {
        queuedSendNowStore.clear(id);
        if (isAtomCommandInterrupted(result)) return;
        throw squashAtomCommandFailure(result);
      }
      setThreadError(threadId, null);
      queuedSendNowStore.markAwaitingDelivery(id);
    } catch (error) {
      queuedSendNowStore.clear(id);
      setThreadError(threadId, error instanceof Error ? error.message : failureMessage);
    }
  };
  const sendingNowQueuedCount = threadHeldMessages.filter(
    (message) => message.status === "sending" || sendingNowIdSet.has(message.id),
  ).length;
  const queuedMessagesChip =
    activeThreadKey === null || threadHeldMessages.length === 0 ? null : (
      <QueuedMessagesChip
        key={activeThreadKey}
        revealSeq={queuedReveal.threadKey === activeThreadKey ? queuedReveal.seq : 0}
        count={threadHeldMessages.length}
        failedCount={threadHeldMessages.filter((message) => message.status === "failed").length}
        sendingCount={sendingNowQueuedCount}
        status={
          sendingNowQueuedCount > 0
            ? phase === "running"
              ? "Stopping current work to send…"
              : "Sending queued message…"
            : hasRunningBackgroundTask &&
                threadHeldMessages.some((message) => isBackgroundHeldMessageId(message.id))
              ? "Waiting for background work"
              : queuedCount === 0
                ? "Waiting to deliver cleanup"
                : phase === "running"
                  ? "Joining the running turn"
                  : "Sends when the current work finishes"
        }
      >
        {(closeQueuedMessages) => (
          <>
            {threadHeldMessages.map((message, index) => {
              const isSendingNow = message.status === "sending" || sendingNowIdSet.has(message.id);
              return (
                <div
                  key={message.id}
                  className="group flex items-start gap-2 rounded-lg border border-border/60 bg-card/60 p-2"
                  role="status"
                >
                  <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md bg-muted text-[10px] tabular-nums text-muted-foreground">
                    {index + 1}
                  </span>
                  <span className="sr-only">
                    {isSendingNow
                      ? "Sending"
                      : message.status === "failed"
                        ? "Send failed"
                        : "Queued"}
                  </span>
                  <span
                    className="min-w-0 flex-1 whitespace-pre-wrap break-words text-xs leading-relaxed line-clamp-3"
                    title={message.error ?? message.text}
                  >
                    {message.error ?? (message.text || "Attachment")}
                  </span>
                  {message.attachmentCount > 0 && (
                    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      {message.attachmentCount} attachment{message.attachmentCount === 1 ? "" : "s"}
                    </span>
                  )}
                  {message.status === "failed" && (
                    <Button
                      variant="ghost"
                      size="xs"
                      className={isPhonePortraitViewport ? "px-1.5" : undefined}
                      onClick={() => heldMessageQueue.retry(message.id)}
                      title="Retry"
                    >
                      {isPhonePortraitViewport ? (
                        <RotateCcwIcon className="size-3.5" aria-hidden="true" />
                      ) : null}
                      <span className={isPhonePortraitViewport ? "sr-only" : undefined}>Retry</span>
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="xs"
                    className={isPhonePortraitViewport ? "px-1.5" : undefined}
                    disabled={isSendingNow}
                    aria-busy={isSendingNow || undefined}
                    onClick={() => void sendHeldMessageNow(message.id)}
                    title="Interrupt current work and send queued messages in order. Earlier messages go first."
                  >
                    {isSendingNow ? (
                      <LoaderCircleIcon
                        className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
                        aria-hidden="true"
                      />
                    ) : isPhonePortraitViewport ? (
                      <SendHorizontalIcon className="size-3.5 shrink-0" aria-hidden="true" />
                    ) : null}
                    <span className={isPhonePortraitViewport ? "sr-only" : undefined}>
                      {isSendingNow ? "Sending…" : "Send now"}
                    </span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    className={isPhonePortraitViewport ? "px-1.5" : undefined}
                    disabled={isSendingNow}
                    onClick={() => {
                      // Edit moves the message into the composer, so the popup gets
                      // out of the way of where it went.
                      closeQueuedMessages();
                      void removeHeldMessage(message.id, true);
                    }}
                    title="Edit"
                  >
                    {isPhonePortraitViewport ? (
                      <PencilIcon className="size-3.5" aria-hidden="true" />
                    ) : null}
                    <span className={isPhonePortraitViewport ? "sr-only" : undefined}>Edit</span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    className={isPhonePortraitViewport ? "px-1.5" : undefined}
                    disabled={message.status === "sending"}
                    onClick={() => void removeHeldMessage(message.id)}
                    title="Cancel"
                  >
                    {isPhonePortraitViewport ? (
                      <XIcon className="size-3.5" aria-hidden="true" />
                    ) : null}
                    <span className={isPhonePortraitViewport ? "sr-only" : undefined}>Cancel</span>
                  </Button>
                </div>
              );
            })}
          </>
        )}
      </QueuedMessagesChip>
    );
  const visibleAgentAutoResumePending = shouldAnnounceAgentAutoResume({
    pending: agentAutoResumePending,
    isWorking,
    hasRunningBackgroundTask,
  });
  const timelineIsWorking = isWorking || agentAutoResumePending || visibleStartupAutoResumePending;
  // The turn settled but the tasks it started are still running: the
  // transcript keeps a working row naming them rather than reading as done.
  const showsBackgroundWork = hasRunningBackgroundTask && !isWorking;
  const timelineWorkStartedAt = isWorking
    ? activeWorkStartedAt
    : visibleStartupAutoResumePending
      ? (startupAutoResumeStartedAt ??
        (serverStartupAutoResumePending ? (serverPendingWork?.since ?? null) : null))
      : agentAutoResumePending
        ? (serverPendingWork?.since ?? activeLatestTurn?.completedAt ?? activeWorkStartedAt)
        : activeWorkStartedAt;
  const timelineEntries = useMemo(
    () =>
      deriveTimelineEntries(timelineMessages, activeThread?.proposedPlans ?? [], workLogEntries),
    [activeThread?.proposedPlans, timelineMessages, workLogEntries],
  );
  const resumableRuntimeErrorActivityId = useMemo(
    () =>
      deriveResumableRuntimeErrorActivityId({
        timelineEntries,
        latestTurn: activeLatestTurn,
        session: activeThread?.session ?? null,
      }),
    [activeLatestTurn, activeThread?.session, timelineEntries],
  );
  // Rows the server has not echoed back yet, so the delivery indicator can say
  // "sending" rather than claiming a message it has not stored was sent.
  const pendingMessageIds = useMemo((): ReadonlySet<string> => {
    // The common case while a turn streams: nothing local is waiting.
    if (recoveredSendMessages.length === 0 && optimisticUserMessages.length === 0) {
      return NO_PENDING_MESSAGE_IDS;
    }
    const serverIds = new Set(displayServerMessages.map((message) => message.id));
    return new Set(
      [...recoveredSendMessages, ...optimisticUserMessages]
        .filter((message) => !serverIds.has(message.id))
        .map((message) => message.id),
    );
  }, [displayServerMessages, optimisticUserMessages, recoveredSendMessages]);
  // Coalesced sends only receipt the newest message of the batch, so widen the
  // set by send order before anything reads it. See expandDeliveredMessageIds.
  const deliveredMessageIds = useMemo(
    () =>
      expandDeliveredMessageIds(
        timelineMessages
          .filter((message) => message.role === "user" && message.voiceTranscript !== true)
          .map((message) => message.id),
        receiptedMessageIds,
      ),
    [receiptedMessageIds, timelineMessages],
  );
  const promotedQueuedGrokMessageIds = useMemo(
    () => derivePromotedQueuedMessageIds(threadActivities),
    [threadActivities],
  );
  const queuedGrokMessageIds = useMemo(
    () =>
      deriveQueuedGrokMessageIds({
        activeSessionProviderDriver,
        phase,
        messages: timelineMessages,
        activeWorkStartedAt,
        promotedMessageIds: promotedQueuedGrokMessageIds,
        pendingMessageIds,
        deliveredMessageIds,
      }),
    [
      activeSessionProviderDriver,
      activeWorkStartedAt,
      deliveredMessageIds,
      pendingMessageIds,
      phase,
      promotedQueuedGrokMessageIds,
      timelineMessages,
    ],
  );
  const hasQueuedGrokMessages = queuedGrokMessageIds.length > 0;
  const queuedGrokMessageIdsRef = useRef(queuedGrokMessageIds);
  const deliveredMessageIdsRef = useRef(deliveredMessageIds);
  useLayoutEffect(() => {
    queuedGrokMessageIdsRef.current = queuedGrokMessageIds;
    deliveredMessageIdsRef.current = deliveredMessageIds;
  }, [deliveredMessageIds, queuedGrokMessageIds]);
  const awaitingQueuedDeliveryIdsRef = useRef<string[]>([]);
  const [queuedGrokDrainActive, setQueuedGrokDrainActive] = useState(false);
  const isPromotingQueuedMessages =
    queuedMessagePromotionInFlight || (queuedGrokDrainActive && hasQueuedGrokMessages);
  useEffect(() => {
    awaitingQueuedDeliveryIdsRef.current = [];
    setQueuedGrokDrainActive(false);
  }, [activeThreadKey]);
  const newestUserMessageId = useMemo(() => {
    for (let index = timelineMessages.length - 1; index >= 0; index -= 1) {
      const message = timelineMessages[index];
      // Voice-transcript rows never reach a provider; skipping them keeps the
      // delivery indicator on the newest genuinely dispatched message instead
      // of letting a spoken row suppress it.
      if (message?.role === "user" && message.voiceTranscript !== true) return message.id;
    }
    return null;
  }, [timelineMessages]);
  // A turn-start that failed for good leaves the newest message persisted but
  // never sent; the row says so and offers Send again instead of "Queued".
  const unsentMessage = useMemo(() => {
    const index = timelineMessages.findLastIndex((message) => message.id === newestUserMessageId);
    const message = timelineMessages[index];
    return deriveUnsentMessage({
      activities: threadActivities,
      newestUserMessage: message,
      delivered: deliveredMessageIds,
      deliveryInFlight:
        isWorking ||
        (serverPendingWork ?? null) !== null ||
        (message !== undefined && pendingMessageIds.has(message.id)),
      answeredAfter: timelineMessages.slice(index + 1).some((entry) => entry.role === "assistant"),
    });
  }, [
    deliveredMessageIds,
    isWorking,
    newestUserMessageId,
    pendingMessageIds,
    serverPendingWork,
    threadActivities,
    timelineMessages,
  ]);
  // The timeline's row context is memoized; a fresh callback every render
  // would re-render every row.
  const sendHeldMessageNowRef = useRef(sendHeldMessageNow);
  useLayoutEffect(() => {
    sendHeldMessageNowRef.current = sendHeldMessageNow;
  }, [sendHeldMessageNow]);
  const sendUnsentMessageAgain = useCallback(
    (messageId: MessageId) =>
      void sendHeldMessageNowRef.current(
        messageId,
        "Could not send the message again.",
        "Message didn't start sending in time. Try Send again.",
      ),
    [],
  );
  const [dockedDraftHeroThreadKey, setDockedDraftHeroThreadKey] = useState<string | null>(null);
  const draftHeroDockRequested =
    activeThreadKey !== null && dockedDraftHeroThreadKey === activeThreadKey;
  const isDraftHeroState =
    isLocalDraftThread && timelineEntries.length === 0 && !isWorking && !draftHeroDockRequested;
  // Terminal mode hides the composer footer, so the usage pill moves to the
  // same top-center row the New Thread view uses.
  const providerUsagePlacement =
    showProviderUsageBar && !activeProviderAuthenticationPaused
      ? resolveProviderUsagePlacement(isDraftHeroState || terminalMainSurfaceActive)
      : null;
  const dockPhoneDraftComposer = shouldDockPhoneDraftComposer({
    isDraftHeroState,
    isPhonePortrait: isPhonePortraitViewport,
    isComposerFocused: phoneComposerFocused,
  });
  const chatFooterLayout = resolveChatFooterLayout({
    isDraftHeroState,
    dockPhoneDraftComposer,
    keyboardInset: phoneVisualViewportBottomInset,
  });
  const [
    attachDraftHeroTransitionGroupRef,
    attachDraftHeroComposerAnchorRef,
    captureDraftHeroComposerRect,
  ] = useDraftHeroLayoutTransition(isDraftHeroState);
  const { turnDiffSummaries, inferredCheckpointTurnCountByTurnId } =
    useTurnDiffSummaries(activeThread);
  const turnDiffSummaryByAssistantMessageId = useMemo(() => {
    const byMessageId = new Map<MessageId, TurnDiffSummary>();
    const lastAssistantByTurn = new Map<string, MessageId>();
    for (const message of activeThread?.messages ?? []) {
      if (message.role === "assistant" && message.turnId) {
        lastAssistantByTurn.set(message.turnId, message.id);
      }
    }
    for (const summary of turnDiffSummaries) {
      const messageId = lastAssistantByTurn.get(summary.turnId) ?? summary.assistantMessageId;
      if (messageId) byMessageId.set(messageId, summary);
    }
    return byMessageId;
  }, [turnDiffSummaries, activeThread?.messages]);
  const revertTurnCountByUserMessageId = useMemo(() => {
    const byUserMessageId = new Map<MessageId, number>();
    for (let index = 0; index < timelineEntries.length; index += 1) {
      const entry = timelineEntries[index];
      if (!entry || entry.kind !== "message" || entry.message.role !== "user") {
        continue;
      }

      for (let nextIndex = index + 1; nextIndex < timelineEntries.length; nextIndex += 1) {
        const nextEntry = timelineEntries[nextIndex];
        if (!nextEntry || nextEntry.kind !== "message") {
          continue;
        }
        if (nextEntry.message.role === "user") {
          break;
        }
        const summary = turnDiffSummaryByAssistantMessageId.get(nextEntry.message.id);
        if (!summary) {
          continue;
        }
        const turnCount =
          summary.checkpointTurnCount ?? inferredCheckpointTurnCountByTurnId[summary.turnId];
        if (typeof turnCount !== "number") {
          break;
        }
        byUserMessageId.set(entry.message.id, Math.max(0, turnCount - 1));
        break;
      }
    }

    return byUserMessageId;
  }, [inferredCheckpointTurnCountByTurnId, timelineEntries, turnDiffSummaryByAssistantMessageId]);

  const gitCwd = activeProject
    ? projectScriptCwd({
        project: { cwd: activeProject.workspaceRoot },
        worktreePath: activeThread?.worktreePath ?? null,
      })
    : null;
  const gitStatusCwd = activeThread?.worktreePath ?? gitCwd;
  const gitStatusQuery = useEnvironmentQuery(
    gitStatusCwd === null
      ? null
      : vcsEnvironment.status({
          environmentId,
          input: { cwd: gitStatusCwd },
        }),
  );
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const availableEditors = useAtomValue(primaryServerAvailableEditorsAtom);
  const activeProviderStatus = useMemo(() => {
    if (activeProviderInstanceId) {
      return (
        providerStatuses.find((status) => status.instanceId === activeProviderInstanceId) ?? null
      );
    }
    const defaultInstanceId = defaultInstanceIdForDriver(selectedProvider);
    return providerStatuses.find((status) => status.instanceId === defaultInstanceId) ?? null;
  }, [activeProviderInstanceId, providerStatuses, selectedProvider]);
  const {
    providerAccountSwitch,
    providerAccountSwitchCancelling,
    providerAccountSwitchHidden,
    providerAccountSwitchSubmittingCode,
    pendingProviderAccountSwitchInstanceId,
    providerAuthOpensHere,
    beginProviderAccountSwitch,
    requestProviderAccountSwitch,
    clearPendingProviderAccountSwitch,
    dismissProviderAccountSwitch,
    clearProviderAccountSwitchState,
    retryProviderAccountSwitch,
    showProviderAccountSwitch,
    cancelActiveProviderAccountSwitch,
    submitActiveProviderAuthenticationCode,
    openProviderAuthenticationLink,
    openProviderAuthenticationLinkHere,
  } = useChatProviderAccountSwitch({
    environmentId,
    providerStatuses,
    activeProviderStatus,
    newClaudeAccountLoginRef,
  });
  useLayoutEffect(() => {
    requestProviderAccountSwitchRef.current = requestProviderAccountSwitch;
  }, [requestProviderAccountSwitch]);
  const providerStatusBannerKey = getProviderStatusBannerKey(activeProviderStatus);
  const providerStatusScopeKey = activeProviderStatus
    ? `${environmentId}:${activeProviderStatus.instanceId}`
    : null;
  const [dismissedProviderBannerByScope, setDismissedProviderBannerByScope] = useState<
    Readonly<Record<string, string>>
  >(() => ({}));
  useEffect(() => {
    if (!providerStatusScopeKey || providerStatusBannerKey !== null) return;
    setDismissedProviderBannerByScope((current) => {
      if (!(providerStatusScopeKey in current)) return current;
      const { [providerStatusScopeKey]: _cleared, ...rest } = current;
      return rest;
    });
  }, [providerStatusBannerKey, providerStatusScopeKey]);
  const dismissedProviderStatusBannerKey = providerStatusScopeKey
    ? (dismissedProviderBannerByScope[providerStatusScopeKey] ?? null)
    : null;
  const visibleProviderStatus = shouldShowProviderStatusBanner(
    activeProviderStatus,
    dismissedProviderStatusBannerKey,
  )
    ? activeProviderStatus
    : null;
  // ProviderStatusBanner overlays the top of the timeline (`absolute top-0`),
  // whereas ThreadErrorBanner sits in normal flow above the scroll container
  // and still benefits from the smooth top scroll fade underneath it.
  const hasOverlayTimelineTopBanner = visibleProviderStatus !== null;
  const activeProjectCwd = activeProject?.workspaceRoot ?? null;
  const activeThreadWorktreePath = activeThread?.worktreePath ?? null;
  const activeWorkspaceRoot = activeThreadWorktreePath ?? activeProjectCwd ?? undefined;
  const turnFileReferences = useMemo(
    () =>
      collectThreadFileReferencesByTurnId({
        messages: activeThread?.messages ?? [],
        activities: activeThread?.activities ?? [],
        ...(activeWorkspaceRoot ? { cwd: activeWorkspaceRoot } : {}),
      }),
    [activeThread?.messages, activeThread?.activities, activeWorkspaceRoot],
  );
  const activeTerminalLaunchContext =
    terminalUiLaunchContext?.threadId === activeThreadId ? terminalUiLaunchContext : null;
  // Default true while loading to avoid toolbar flicker.
  const isGitRepo = gitStatusQuery.data?.isRepo ?? true;
  const showComposerContextStrip = isGitRepo && activeProject !== null;
  const initialDiffPanelGitScope =
    gitStatusQuery.data?.hasWorkingTreeChanges === true
      ? ("unstaged" as const)
      : ("branch" as const);
  const diffPanelGitStatusResolutionKey = gitStatusQuery.data ? "resolved" : "pending";
  const terminalShortcutLabelOptions = useMemo(
    () => ({
      context: {
        terminalFocus: true,
        terminalOpen: terminalMainSurfaceActive,
      },
    }),
    [terminalMainSurfaceActive],
  );
  const splitTerminalShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "terminal.split", terminalShortcutLabelOptions),
    [keybindings, terminalShortcutLabelOptions],
  );
  const splitTerminalVerticalShortcutLabel = useMemo(
    () =>
      shortcutLabelForCommand(keybindings, "terminal.splitVertical", terminalShortcutLabelOptions),
    [keybindings, terminalShortcutLabelOptions],
  );
  const newTerminalShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "terminal.new", terminalShortcutLabelOptions),
    [keybindings, terminalShortcutLabelOptions],
  );
  const closeTerminalShortcutLabel = useMemo(
    () => shortcutLabelForCommand(keybindings, "terminal.close", terminalShortcutLabelOptions),
    [keybindings, terminalShortcutLabelOptions],
  );
  const onToggleDiff = useCallback(() => {
    if (!isServerThread) {
      return;
    }
    if (!diffOpen) {
      onDiffPanelOpen?.();
    }
    if (activeThreadRef) {
      if (shouldUsePlanSidebarSheet && secondaryRightPanelSurface?.kind === "diff") {
        useRightPanelStore
          .getState()
          .activateSurface(activeThreadRef, secondaryRightPanelSurface.id);
      } else {
        useRightPanelStore.getState().toggle(activeThreadRef, "diff");
      }
    }
  }, [
    activeThreadRef,
    diffOpen,
    isServerThread,
    onDiffPanelOpen,
    secondaryRightPanelSurface,
    shouldUsePlanSidebarSheet,
  ]);

  const envLocked = Boolean(
    activeThread &&
    (activeThread.messages.length > 0 ||
      (activeThread.session !== null && activeThread.session.status !== "stopped")),
  );

  // Handle environment change for draft threads.  When the user picks a
  // different environment we update the draft context to point at the physical
  // project in that environment while keeping the same logical project.
  const onEnvironmentChange = useCallback(
    (nextEnvironmentId: EnvironmentId) => {
      if (envLocked || !draftId) return;
      const target = logicalProjectEnvironments.find(
        (env) => env.environmentId === nextEnvironmentId,
      );
      if (!target) return;
      setDraftThreadContext(draftId, {
        projectRef: scopeProjectRef(target.environmentId, target.projectId),
      });
    },
    [draftId, envLocked, logicalProjectEnvironments, setDraftThreadContext],
  );

  const activeTerminalGroup =
    terminalUiState.terminalGroups.find(
      (group) => group.id === terminalUiState.activeTerminalGroupId,
    ) ??
    terminalUiState.terminalGroups.find((group) =>
      group.terminalIds.includes(terminalUiState.activeTerminalId),
    ) ??
    null;
  const setThreadError = useCallback(
    (targetThreadId: ThreadId | null, error: string | null) => {
      if (!targetThreadId) return;
      const nextError = sanitizeThreadErrorMessage(error);
      const nextEntry: LocalThreadErrorEntry = { message: nextError, at: Date.now() };
      if (
        shouldWriteThreadErrorToCurrentServerThread({
          activeServerThread,
          routeThreadRef,
          targetThreadId,
        })
      ) {
        setLocalServerErrorsByThreadKey((existing) => {
          if (nextError === null) {
            if (existing[routeThreadKey] === undefined) return existing;
            const next = { ...existing };
            delete next[routeThreadKey];
            return next;
          }
          if ((existing[routeThreadKey]?.message ?? null) === nextError) {
            return existing;
          }
          return {
            ...existing,
            [routeThreadKey]: nextEntry,
          };
        });
        return;
      }
      const localDraftErrorKey = draftId ?? targetThreadId;
      setLocalDraftErrorsByDraftId((existing) => {
        if (nextError === null) {
          if (existing[localDraftErrorKey] === undefined) return existing;
          const next = { ...existing };
          delete next[localDraftErrorKey];
          return next;
        }
        if ((existing[localDraftErrorKey]?.message ?? null) === nextError) {
          return existing;
        }
        return {
          ...existing,
          [localDraftErrorKey]: nextEntry,
        };
      });
    },
    [activeServerThread, draftId, routeThreadKey, routeThreadRef],
  );
  useLayoutEffect(() => {
    setThreadErrorRef.current = setThreadError;
  }, [setThreadError]);
  useEffect(() => {
    if (activeThreadKey === null || serverMessages === undefined) return;
    const stillPendingIds = new Set<string>();
    for (const message of serverHeldMessages) stillPendingIds.add(message.id);
    if (unsentMessage !== null) stillPendingIds.add(unsentMessage.messageId);
    queuedSendNowStore.reconcile(activeThreadKey, stillPendingIds);
  }, [activeThreadKey, queuedSendNowEntries, serverHeldMessages, serverMessages, unsentMessage]);
  useEffect(() => {
    if (!activeThread || activeThreadKey === null) return;
    const delayMs = queuedSendNowStore.nextExpiryDelayMs(activeThreadKey, Date.now());
    if (delayMs === null) return;
    const targetThreadId = activeThread.id;
    const targetThreadKey = activeThreadKey;
    const timer = window.setTimeout(() => {
      const expired = queuedSendNowStore.expireStale(targetThreadKey, Date.now());
      const message = expired[0]?.timeoutMessage;
      if (message) setThreadError(targetThreadId, message);
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [activeThread, activeThreadKey, queuedSendNowEntries, setThreadError]);
  useEffect(() => {
    if (
      !activeThread ||
      !activeThreadKey ||
      activeQueuedMessagePromotionState?.phase !== "awaiting-projection"
    ) {
      return;
    }
    const outcome = settleQueuedMessagePromotion({
      phasesRef: queuedMessagePromotionPhasesRef,
      setPhases: setQueuedMessagePromotionPhases,
      threadKey: activeThreadKey,
      activities: threadActivities,
    });
    if (outcome?.status === "failed") {
      setQueuedGrokDrainActive(false);
      awaitingQueuedDeliveryIdsRef.current = [];
      setThreadError(activeThread.id, outcome.detail);
    }
  }, [
    activeQueuedMessagePromotionState?.phase,
    activeThread,
    activeThreadKey,
    setThreadError,
    threadActivities,
  ]);
  useEffect(() => {
    if (!activeThread || !activeThreadKey || activeQueuedMessagePromotionState === undefined) {
      return;
    }
    const remainingMs =
      QUEUED_MESSAGE_PROMOTION_STALE_MS -
      (Date.now() - activeQueuedMessagePromotionState.startedAtMs);
    const timer = window.setTimeout(
      () => {
        const outcome = expireStaleQueuedMessagePromotion({
          phasesRef: queuedMessagePromotionPhasesRef,
          setPhases: setQueuedMessagePromotionPhases,
          threadKey: activeThreadKey,
          nowMs: Date.now(),
        });
        if (outcome?.status === "failed") {
          setQueuedGrokDrainActive(false);
          awaitingQueuedDeliveryIdsRef.current = [];
          setThreadError(activeThread.id, outcome.detail);
        }
      },
      Math.max(0, remainingMs),
    );
    return () => window.clearTimeout(timer);
  }, [activeQueuedMessagePromotionState, activeThread, activeThreadKey, setThreadError]);
  const dismissThreadError = useCallback(() => {
    if (!activeThread) return;
    setThreadError(activeThread.id, null);
    const persistedError = activeServerThread?.session?.lastError;
    if (persistedError) {
      setDismissedServerErrorsByThreadKey((existing) =>
        existing[routeThreadKey] === persistedError
          ? existing
          : { ...existing, [routeThreadKey]: persistedError },
      );
    }
  }, [activeServerThread?.session?.lastError, activeThread, routeThreadKey, setThreadError]);
  const [resettingSessionThreadKey, setResettingSessionThreadKey] = useState<string | null>(null);
  const resetFailedThreadSession = useCallback(async () => {
    if (!isServerThread || !activeThreadId || resettingSessionThreadKey !== null) return;
    setResettingSessionThreadKey(routeThreadKey);
    try {
      const result = await stopThreadSession({
        environmentId,
        input: { threadId: activeThreadId },
      });
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        throw squashAtomCommandFailure(result);
      }
      dismissThreadError();
      toastManager.add({
        type: "success",
        title: "Provider session reset",
        description: "Your conversation is saved. Send a message to continue.",
      });
    } catch (error) {
      setThreadError(
        activeThreadId,
        error instanceof Error ? error.message : "Could not reset the provider session.",
      );
    } finally {
      setResettingSessionThreadKey(null);
    }
  }, [
    activeThreadId,
    dismissThreadError,
    environmentId,
    isServerThread,
    resettingSessionThreadKey,
    routeThreadKey,
    setThreadError,
    stopThreadSession,
  ]);
  const startHostRepairForThreadError = useCallback(async () => {
    if (!activeServerThread || !hostRepairErrorKey) return;
    setHostRepairStartingErrorKey(hostRepairErrorKey);
    try {
      const result = await startHostRepair({
        environmentId: activeServerThread.environmentId,
        input: { sourceThreadId: activeServerThread.id },
      });
      if (result._tag === "Failure") {
        if (isAtomCommandInterrupted(result)) return;
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not start computer repair",
            description: chatActionErrorMessage(error),
          }),
        );
        return;
      }
      setHostRepairStartedErrorKey(hostRepairErrorKey);
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: "Repair agent started",
          description: `Working in ${result.value.workspaceRoot} under approval-required access.`,
        }),
      );
    } finally {
      setHostRepairStartingErrorKey((current) => (current === hostRepairErrorKey ? null : current));
    }
  }, [activeServerThread, hostRepairErrorKey, startHostRepair]);

  const removeOutboxMessage = async (commandId: string, edit: boolean) => {
    const forget = () =>
      setRemovedOutboxIds((current) => {
        const next = new Set(current);
        next.delete(commandId);
        return next;
      });
    setRemovedOutboxIds((current) => new Set(current).add(commandId));
    const result = await updateOutboxMessage({
      environmentId,
      input: { threadId, commandId: CommandId.make(commandId), action: "remove" },
    });
    if (result._tag === "Failure") {
      forget();
      if (!isAtomCommandInterrupted(result)) {
        setThreadError(threadId, "Couldn't change the saved message. It's still saved.");
      }
      return;
    }
    const outcome = result.value;
    if (outcome._tag !== "Removed") {
      forget();
      setThreadError(
        threadId,
        outcome._tag === "AlreadySent"
          ? "That message already went out, so it can't be changed here."
          : "That message may already have reached the chat, so it can't be changed until the connection says.",
      );
      return;
    }
    setThreadError(threadId, null);
    if (!edit || !activeThreadRef) return;
    // The saved copy carries its files as data URLs, so nothing needs the network.
    const images = await Promise.all(
      outcome.message.attachments.map(async (attachment): Promise<ComposerImageAttachment> => {
        const blob = await (await fetch(attachment.dataUrl)).blob();
        const file = new File([blob], attachment.name, { type: attachment.mimeType });
        const base = {
          id: randomUUID(),
          name: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
          previewUrl: URL.createObjectURL(blob),
          file,
        };
        return attachment.type === "audio"
          ? { ...base, type: "audio", durationMs: attachment.durationMs }
          : { ...base, type: "image" };
      }),
    );
    const current = useComposerDraftStore.getState().getComposerDraft(activeThreadRef);
    setComposerDraftPrompt(
      activeThreadRef,
      [current?.prompt, outcome.message.text].filter(Boolean).join("\n\n"),
    );
    if (images.length > 0) addComposerDraftImages(activeThreadRef, images);
  };

  return {
    sideChatStatusByThreadId,
    refreshProviderUsage,
    redeemProviderUsageReset,
    unlockedSelectedProvider,
    selectedProvider,
    askFewerQuestionsAvailable,
    selectedProviderInstanceId,
    activeProviderInstanceId,
    providerUsageModelSelection,
    phase,
    isThreadInterruptible,
    threadActivities,
    contextCompactionActivityCount,
    isCompactAndContinueBusy,
    setIsCompactAndContinueBusy,
    compactionOperationStage,
    setCompactionOperationStage,
    compactAndContinueInFlightRef,
    resumeIncompleteTurnInFlightRef,
    isResumeIncompleteTurnBusy,
    setIsResumeIncompleteTurnBusy,
    isApplyingComposerSettings,
    setIsApplyingComposerSettings,
    interruptRequestedThreadKey,
    setInterruptRequestedThreadKey,
    isInterrupting,
    INTERRUPT_REARM_MS,
    resumableAssistantMessageId,
    compactionCompletionWaiterRef,
    workLogEntries,
    receiptedMessageIds,
    requestedProviderInstanceId,
    deliveryProvider,
    pendingApprovals,
    pendingUserInputs,
    respondingRequestIds,
    respondingUserInputRequestIds,
    activePendingUserInput,
    activePendingDraftAnswers,
    activePendingQuestionIndex,
    activePendingProgress,
    activePendingResolvedAnswers,
    activePendingIsResponding,
    onRespondToApproval,
    onRespondToUserInput,
    onSelectActivePendingUserInputOption,
    onChangeActivePendingUserInputCustomAnswer,
    onAdvanceActivePendingUserInput,
    onPreviousActivePendingUserInputQuestion,
    providerTasks,
    dismissProviderTasks,
    onStopProviderTask,
    providerTasksChip,
    activeProposedPlan,
    panelProposedPlan,
    taskList,
    proposedPlanStatuses,
    proposedPlanMarkdowns,
    planSidebarLabel,
    showPlanFollowUpPrompt,
    activePendingApproval,
    hasPendingComposerCard,
    hasFocusedPhonePendingAnswer,
    beginLocalDispatch,
    resetLocalDispatch,
    localDispatchStartedAt,
    isPreparingWorktree,
    isSendBusy,
    isWorking,
    activeWorkStartedAt,
    clearAttachmentPreviewHandoff,
    clearAttachmentPreviewHandoffs,
    handoffAttachmentPreviews,
    serverMessages,
    serverAttachmentIds,
    serverAttachmentResources,
    serverAttachmentStates,
    serverAttachmentStateById,
    steerTargetTurnId,
    displayServerMessages,
    voiceTranscriptConversationContext,
    visiblePushToTalkStatus,
    visiblePushToTalkLabel,
    readyVoiceTranscriptionTask,
    pushToTalkEnabledRef,
    pushToTalkToggleRef,
    pushToTalkCancelRef,
    voiceNoteStream,
    timelineMessages,
    serverPendingWork,
    agentAutoResumePending,
    startupAutoResumeStartedAt,
    startupAutoResumeStalled,
    serverStartupAutoResumePending,
    startupAutoResumePending,
    visibleStartupAutoResumePending,
    runningBackgroundTasks,
    hasRunningBackgroundTask,
    backgroundInterruptionFor,
    heldMessages,
    removedQueueIds,
    sentQueueIds,
    serverHeldMessages,
    threadHeldMessages,
    queuedCount,
    queuedSeenRef,
    queuedReveal,
    setQueuedReveal,
    removeHeldMessage,
    queuedSendNowEntries,
    sendingNowIdSet,
    sendHeldMessageNow,
    sendingNowQueuedCount,
    queuedMessagesChip,
    visibleAgentAutoResumePending,
    timelineIsWorking,
    showsBackgroundWork,
    timelineWorkStartedAt,
    timelineEntries,
    resumableRuntimeErrorActivityId,
    pendingMessageIds,
    deliveredMessageIds,
    promotedQueuedGrokMessageIds,
    queuedGrokMessageIds,
    hasQueuedGrokMessages,
    queuedGrokMessageIdsRef,
    deliveredMessageIdsRef,
    awaitingQueuedDeliveryIdsRef,
    queuedGrokDrainActive,
    setQueuedGrokDrainActive,
    isPromotingQueuedMessages,
    newestUserMessageId,
    unsentMessage,
    sendHeldMessageNowRef,
    sendUnsentMessageAgain,
    dockedDraftHeroThreadKey,
    setDockedDraftHeroThreadKey,
    draftHeroDockRequested,
    isDraftHeroState,
    providerUsagePlacement,
    dockPhoneDraftComposer,
    chatFooterLayout,
    turnDiffSummaries,
    inferredCheckpointTurnCountByTurnId,
    turnDiffSummaryByAssistantMessageId,
    revertTurnCountByUserMessageId,
    gitCwd,
    gitStatusCwd,
    gitStatusQuery,
    keybindings,
    availableEditors,
    activeProviderStatus,
    providerAccountSwitch,
    providerAccountSwitchCancelling,
    providerAccountSwitchHidden,
    providerAccountSwitchSubmittingCode,
    pendingProviderAccountSwitchInstanceId,
    providerAuthOpensHere,
    beginProviderAccountSwitch,
    requestProviderAccountSwitch,
    clearPendingProviderAccountSwitch,
    dismissProviderAccountSwitch,
    clearProviderAccountSwitchState,
    retryProviderAccountSwitch,
    showProviderAccountSwitch,
    cancelActiveProviderAccountSwitch,
    submitActiveProviderAuthenticationCode,
    openProviderAuthenticationLink,
    openProviderAuthenticationLinkHere,
    providerStatusBannerKey,
    providerStatusScopeKey,
    dismissedProviderBannerByScope,
    setDismissedProviderBannerByScope,
    dismissedProviderStatusBannerKey,
    visibleProviderStatus,
    hasOverlayTimelineTopBanner,
    activeProjectCwd,
    activeThreadWorktreePath,
    activeWorkspaceRoot,
    turnFileReferences,
    activeTerminalLaunchContext,
    isGitRepo,
    showComposerContextStrip,
    initialDiffPanelGitScope,
    diffPanelGitStatusResolutionKey,
    terminalShortcutLabelOptions,
    splitTerminalShortcutLabel,
    splitTerminalVerticalShortcutLabel,
    newTerminalShortcutLabel,
    closeTerminalShortcutLabel,
    onToggleDiff,
    envLocked,
    onEnvironmentChange,
    activeTerminalGroup,
    setThreadError,
    dismissThreadError,
    resettingSessionThreadKey,
    setResettingSessionThreadKey,
    resetFailedThreadSession,
    startHostRepairForThreadError,
    removeOutboxMessage,
    attachDraftHeroTransitionGroupRef,
    attachDraftHeroComposerAnchorRef,
    captureDraftHeroComposerRect,
  };
}

export type ChatViewTimelineState = ReturnType<typeof useChatViewTimelineState>;
