import {
  type MessageId,
  type ModelSelection,
  RuntimeTaskId,
  type TurnId,
} from "@t3tools/contracts";
import { isSideChatSessionPreparing } from "@t3tools/client-runtime/state/thread-activity";
import { backgroundSendInterruption } from "@t3tools/shared/heldMessages";
import { proposedPlanStatus } from "@t3tools/shared/proposedPlans";
import { isSettingsUpdatePrompt } from "@t3tools/shared/settingsPrompt";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { sharedTimelineStatus } from "@t3tools/client-runtime/state/queued-turn-promotion";
import { isAutoResumePendingWork, shouldAnnounceAgentAutoResume } from "../../agentMode";
import { useTurnDiffSummaries } from "../../hooks/useTurnDiffSummaries";
import { deriveDeliveredMessageIds } from "../../messageDelivery";
import { isProviderTaskActive } from "../../providerTasks";
import {
  deriveActiveWorkStartedAt,
  derivePhase,
  deriveTaskListState,
  deriveTimelineEntries,
  deriveWorkLogEntries,
  findPanelProposedPlan,
  findWaitingProposedPlan,
} from "../../session-logic";
import { type TurnDiffSummary } from "../../types";
import {
  deriveResumableAssistantMessageId,
  deriveResumableRuntimeErrorActivityId,
} from "../chat/MessagesTimeline.logic";
import {
  pendingComposerMaxHeight,
  resolveChatFooterLayout,
  resolveVisualViewportTopInRectSpace,
  shouldDockPhoneDraftComposer,
  sumPaneTopChromeHeights,
} from "../chat/mobileComposerViewport";
import { resolveProviderUsagePlacement } from "../chat/ProviderUsageBar";
import { collectTimelineImages } from "../chat/timelineImageGallery";
import { useChatPendingRequests } from "../chat/useChatPendingRequests";
import { useChatPushToTalk } from "../chat/useChatPushToTalk";
import { useStartupAutoResumeStalled } from "../chat/useChatViewTimers";
import { useDraftHeroLayoutTransition } from "../chat/useDraftHeroLayoutTransition";
import { useLocalDispatchState } from "../chat/useLocalDispatchState";
import { useProviderTasks } from "../chat/useProviderTasks";
import { isThreadWorkInterruptible } from "../ChatView.logic";
import { ProviderTasksChip } from "../ProviderTasksChip";
import { EMPTY_ACTIVITIES, type ChatViewContentProps } from "./chatViewTypes";
import { useChatViewHeldMessagesState } from "./useChatViewHeldMessagesState";
import { useChatViewMessageAttachments } from "./useChatViewMessageAttachments";
import { useChatViewProviderStatusAndUsage } from "./useChatViewProviderStatusAndUsage";
import type { ChatViewThreadState } from "./useChatViewThreadState";
import { useChatViewThreadRecoveryActions } from "./useChatViewThreadRecoveryActions";

export function useChatViewTimelineState(
  _props: ChatViewContentProps,
  threadState: ChatViewThreadState,
) {
  const {
    environmentId,
    embeddedSideChat,
    chatViewRootRef,
    routeServerThreadShell,
    threadDetailLoading,
    stopThreadTask,
    composerDraftTarget,
    transcriptionOwnerKey,
    showProviderUsageBar,
    settings,
    promptRef,
    composerRef,
    isConnecting,
    isRevertingCheckpoint,
    resolvePushToTalkTerminalTargetRef,
    writePushToTalkTranscriptRef,
    setThreadErrorRef,
    isPhonePortraitViewport,
    appVoiceCaptureEnabled,
    composerOverlayElement,
    phoneComposerFocused,
    phoneVisualViewportBottomInset,
    sendInFlightRef,
    terminalMainSurfaceActive,
    activeThread,
    activeThreadKey,
    routeThreadKey,
    activeProviderAuthenticationPaused,
    threadError,
    interactionMode,
    isLocalDraftThread,
    activeThreadId,
    startupResumePendingByThreadKey,
    activeLatestTurn,
    activeSourceProposedPlan,
    threadPlanCatalog,
    latestTurnSettled,
    activeProject,
    activeEnvironmentConnectionPhase,
    activeEnvironmentUnavailable,
    canQueueLocalMessage,
    serverConfig,
    providerStatuses,
    activeSessionProviderDriver,
  } = threadState;

  const providerStatusAndUsage = useChatViewProviderStatusAndUsage(threadState);
  const { askFewerQuestionsAvailable } = providerStatusAndUsage;

  const recoveryActions = useChatViewThreadRecoveryActions(threadState);
  const { setThreadError } = recoveryActions;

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
    worktreePath: activeThread?.worktreePath ?? null,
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

  const messageAttachments = useChatViewMessageAttachments(threadState, {
    receiptedMessageIds,
    threadActivities,
  });
  const {
    serverMessages,
    serverAttachmentStateById,
    steerTargetTurnId,
    voiceTranscriptConversationContext,
    timelineMessages,
    pendingMessageIds,
    deliveredMessageIds,
    withdrawnPromptIds,
    newestUserMessageId,
  } = messageAttachments;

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
  const newestUserMessageCreatedAt = timelineMessages.findLast(
    (message) => message.id === newestUserMessageId,
  )?.createdAt;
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
  const shared = useMemo(
    () =>
      sharedTimelineStatus({
        session: activeThread?.session,
        activities: threadActivities,
        authenticationPaused: activeProviderAuthenticationPaused,
        isWorking,
        startupPending: startupAutoResumePending,
        pendingWork: serverPendingWork,
        hasRunningBackgroundTask,
        newestUserMessageId,
        newestUserMessageCreatedAt,
      }),
    [
      activeThread?.session,
      threadActivities,
      activeProviderAuthenticationPaused,
      isWorking,
      startupAutoResumePending,
      serverPendingWork,
      hasRunningBackgroundTask,
      newestUserMessageId,
      newestUserMessageCreatedAt,
    ],
  );
  const { visibleStartupAutoResumePending } = shared;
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

  const heldMessagesState = useChatViewHeldMessagesState(threadState, {
    phase,
    threadActivities,
    receiptedMessageIds,
    steerTargetTurnId,
    serverMessages,
    serverAttachmentStateById,
    timelineMessages,
    pendingMessageIds,
    deliveredMessageIds,
    withdrawnPromptIds,
    newestUserMessageId,
    isWorking,
    activeWorkStartedAt,
    serverPendingWork,
    hasRunningBackgroundTask,
    setThreadError,
  });

  // Held for a slot, the continuation is not about to run; its own row says so.
  const agentAutoResuming = agentAutoResumePending && shared.slotHold === null;
  const visibleAgentAutoResumePending = shouldAnnounceAgentAutoResume({
    pending: agentAutoResuming,
    isWorking: shared.working,
    hasRunningBackgroundTask,
  });
  const timelineIsWorking = shared.working || agentAutoResuming || visibleStartupAutoResumePending;
  // The turn settled but the tasks it started are still running: the
  // transcript keeps a working row naming them rather than reading as done.
  const showsBackgroundWork = hasRunningBackgroundTask && !shared.working;
  const timelineWorkStartedAt = shared.working
    ? (shared.startedAt ?? activeWorkStartedAt)
    : visibleStartupAutoResumePending
      ? (startupAutoResumeStartedAt ??
        (serverStartupAutoResumePending ? (serverPendingWork?.since ?? null) : null))
      : agentAutoResuming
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
  const activeProviderInstanceId =
    activeThread?.session?.providerInstanceId ?? activeThread?.modelSelection.instanceId;
  const activeProviderSupportsRollback =
    providerStatuses.find((provider) => provider.instanceId === activeProviderInstanceId)
      ?.runtimeCapabilities?.threadRollback !== false;
  const revertTurnCountByUserMessageId = useMemo(() => {
    const byUserMessageId = new Map<MessageId, number>();
    if (!activeProviderSupportsRollback) {
      return byUserMessageId;
    }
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
  }, [
    activeProviderSupportsRollback,
    inferredCheckpointTurnCountByTurnId,
    timelineEntries,
    turnDiffSummaryByAssistantMessageId,
  ]);

  const [unavailableImageIds, setUnavailableImageIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  useEffect(() => {
    setUnavailableImageIds(new Set());
  }, [routeThreadKey]);
  const onMarkImageUnavailable = useCallback(
    (imageId: string) =>
      setUnavailableImageIds((previous) =>
        previous.has(imageId) ? previous : new Set(previous).add(imageId),
      ),
    [],
  );
  const timelineImages = useMemo(
    () => collectTimelineImages(timelineEntries, activeThreadId ?? null, unavailableImageIds),
    [activeThreadId, timelineEntries, unavailableImageIds],
  );

  return {
    ...providerStatusAndUsage,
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
    ...messageAttachments,
    visiblePushToTalkStatus,
    visiblePushToTalkLabel,
    readyVoiceTranscriptionTask,
    pushToTalkEnabledRef,
    pushToTalkToggleRef,
    pushToTalkCancelRef,
    voiceNoteStream,
    serverPendingWork,
    agentAutoResumePending: agentAutoResuming,
    startupAutoResumeStartedAt,
    startupAutoResumeStalled,
    serverStartupAutoResumePending,
    startupAutoResumePending,
    shared,
    visibleStartupAutoResumePending,
    runningBackgroundTasks,
    hasRunningBackgroundTask,
    backgroundInterruptionFor,
    ...heldMessagesState,
    visibleAgentAutoResumePending,
    timelineIsWorking,
    showsBackgroundWork,
    timelineWorkStartedAt,
    timelineEntries,
    timelineImages,
    unavailableImageIds,
    onMarkImageUnavailable,
    resumableRuntimeErrorActivityId,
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
    ...recoveryActions,
    attachDraftHeroTransitionGroupRef,
    attachDraftHeroComposerAnchorRef,
    captureDraftHeroComposerRect,
  };
}

export type ChatViewTimelineState = ReturnType<typeof useChatViewTimelineState>;
