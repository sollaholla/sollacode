import { pendingSendMessages } from "../chat/pendingSends";
import { type OfflineOutboxMessage, useOfflineOutboxChipPhase } from "../chat/OfflineOutbox";
import {
  CommandId,
  type EnvironmentId,
  type PreviewSessionSnapshot,
  type ProjectId,
  ProviderInstanceId,
  type ScopedThreadRef,
  ThreadId,
  type OrchestrationMessageInputOrigin,
  TerminalOpenInput,
} from "@t3tools/contracts";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { scriptsForThread } from "@t3tools/shared/projectScripts";
import { truncate } from "@t3tools/shared/String";
import { resolveTerminalSessionLabel } from "@t3tools/shared/terminalLabels";
import { useAtomValue } from "@effect/atom-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isElectron } from "../../env";
import { canReferenceLocalComposerFiles } from "../../composer-logic";
import { isLatestTurnSettled } from "../../session-logic";
import { type LegendListRef } from "@legendapp/list/react";
import { useUiStateStore } from "../../uiStateStore";
import { DEFAULT_INTERACTION_MODE, DEFAULT_RUNTIME_MODE, type ChatMessage } from "../../types";
import { useTheme } from "../../hooks/useTheme";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useOnScreenKeyboard } from "../../hooks/useOnScreenKeyboard";
import { shouldOfferAppVoiceCapture } from "../chat/appVoiceCaptureAvailability";
import {
  composerViewportBottomInset,
  resolvePhoneComposerFocus,
  resolvePhoneKeyboardInset,
  resolveVisualViewportTopInRectSpace,
} from "../chat/mobileComposerViewport";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../../rightPanelLayout";
import {
  clampRightPanelSplitRatio,
  resolveRightPanelThreadFocus,
  selectActiveRightPanel,
  selectActiveRightPanelSurface,
  selectSecondaryRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../../rightPanelStore";
import {
  isPreviewSupportedInRuntime,
  setActivePreviewTab,
  useThreadPreviewState,
  type DesktopPreviewOverlay,
} from "../../previewStateStore";
import { previewControllerFromAgentControl } from "../preview/previewTabAgentIndicator";
import { getConfiguredPreviewUrls } from "../preview/previewEmptyStateLogic";
import {
  PreviewDownloadApprovalActions,
  previewDownloadApprovalSource,
} from "../preview/PreviewDownloadApprovalPrompt";
import { reconcileHydratedBrowserSurfaces } from "../preview/reconcileHydratedBrowserSurfaces";
import {
  resolveNewSimulatorSessions,
  type SimulatorSessionsSeen,
} from "../simulator/simulatorAutoFocus";
import {
  selectThreadPreviewMiniPlayer,
  usePreviewMiniPlayerStore,
} from "../../previewMiniPlayerStore";
import { DownloadIcon, LogInIcon, TriangleAlertIcon } from "lucide-react";

import { stackedThreadToast, toastManager } from "../ui/toast";
import { takenOverPreviewTabs } from "@t3tools/client-runtime/preview/tab-control";
import { type ChatAuxDialogsHandle } from "../chat/ChatAuxDialogs";
import { type PushToTalkTerminalTarget } from "../chat/useChatPushToTalk";
import { useChatThreadHistory } from "../chat/useChatThreadHistory";
import { useWaitingOnYouAttachment } from "../agents/waitingOnYouAttachment";
import { newDraftId, newThreadId } from "~/lib/utils";
import { NO_PROVIDER_MODEL_SELECTION } from "../../providerInstances";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "../../logicalProject";
import { buildDraftThreadRouteParams } from "../../threadRoutes";
import {
  type ComposerImageAttachment,
  type DraftThreadEnvMode,
  markPromotedDraftThreadByRef,
  useComposerDraftModelState,
  useComposerDraftStore,
  type DraftId,
} from "../../composerDraftStore";
import { type TerminalContextDraft } from "../../lib/terminalContext";
import { type ElementContextDraft } from "../../lib/elementContext";
import { environmentCatalog } from "../../connection/catalog";
import {
  PHONE_TERMINAL_LAYOUT_MEDIA_QUERY,
  resolveTerminalModeFullscreen,
} from "../../terminalModeLayout";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../../terminalUiStateStore";
import {
  useKnownTerminalSessions,
  useThreadRunningTerminalIds,
} from "../../state/terminalSessions";
import { useEnvironmentQuery } from "../../state/query";
import { primaryServerSettingsAtom, serverEnvironment } from "../../state/server";
import { terminalEnvironment } from "../../state/terminal";
import { threadEnvironment, useEnvironmentThread } from "../../state/threads";
import {
  useEnvironment,
  useEnvironmentLabelsById,
  usePrimaryEnvironment,
} from "../../state/environments";
import {
  useProject,
  useProjects,
  useThread,
  useThreadDetail,
  useThreadProposedPlans,
  useThreadShell,
  useThreadStatus,
  readEnvironmentSupportsSideChats,
} from "../../state/entities";
import { environmentShell } from "../../state/shell";
import { scopeThreadShell } from "@t3tools/client-runtime/state/models";
import { type ChatComposerHandle } from "../chat/ChatComposer";
import { retainBackgroundScope } from "../../lib/backgroundActivityReporter";
import { useConnectionChipShown } from "../chat/ComposerConnectionChip";
import { useConnectionLossShown } from "../../hooks/useConnectionLossShown";
import { useThreadActions } from "../../hooks/useThreadActions";
import {
  deriveWorkingSideChatsByParent,
  sideChatDisplayTitle,
  sideChatParentActivityKey,
} from "../../sideChat";
import { useStartupResumeStore } from "../../startupResumeStore";
import { deriveWorkingTerminalActivity } from "../../terminalActivity";
import { requestTerminalGeometryActivation } from "../../terminalGeometryActivation";
import { THIN_PORTRAIT_MOBILE_MEDIA_QUERY } from "../chat/mobileImageViewer";
import { isHostRepairEligibleThreadError } from "../chat/ThreadErrorBanner";
import { type ComposerBannerStackItem } from "../chat/ComposerBannerStack";
import {
  isProviderAuthenticationPauseActive,
  resolveThreadProviderAuthStatus,
} from "../chat/providerAuthPause";
import { useProviderUsageStore } from "../../providerUsageStore";
import {
  authoritativeThreadSettingsFingerprint,
  buildLocalDraftThread,
  buildLoadingThreadFromShell,
  canQueueLocalMessageDuringReconnect,
  deriveActiveSessionProviderDriver,
  isThreadAlreadyExistsError,
  shouldCreateServerThreadForTerminalStart,
  shouldPersistComposerModelDefaults,
  LAST_INVOKED_SCRIPT_BY_PROJECT_KEY,
  LastInvokedScriptByProjectSchema,
  PullRequestDialogState,
  type QueuedMessagePromotionPhases,
  deriveLockedProvider,
  retainClosingSideChatThreadIds,
  resolveDraftThreadCreateModelSelection,
  resolveVisibleServerThreadError,
  startNewThreadForProject,
} from "../ChatView.logic";
import { resolveThreadSyncPhase, threadSyncBlocksSend } from "../../threadSync";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useComposerHandleContext } from "../../composerHandleContext";
import { createProviderUsageRefreshCoordinator } from "../settings/providerUsageRefresh";
import { previewEnvironment } from "../../state/preview";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { ServerUpdateAction } from "../ServerUpdateAction";
import {
  buildVersionMismatchDismissalKey,
  dismissVersionMismatch,
  isVersionMismatchDismissed,
  resolveServerConfigVersionMismatch,
  resolveServerSelfUpdateCapability,
  resolveVersionSkewDirection,
  versionSkewGuidance,
} from "../../versionSkew";
import { shouldRouteTranscriptToTerminal } from "../../pushToTalk";
import { TYPE_TO_FOCUS_EDITABLE_SELECTOR } from "../chat/typeToFocus";
import {
  EMPTY_PENDING_FILE_SURFACE_IDS,
  EMPTY_PROVIDERS,
  observedAuthoritativeThreadSettings,
  type ChatViewContentProps,
  type EnvironmentUnavailableState,
  type LocalThreadErrorEntry,
  type TerminalLaunchContext,
  type ThreadPlanCatalogEntry,
} from "./chatViewTypes";

export function useChatViewThreadState(props: ChatViewContentProps) {
  const {
    environmentId,
    threadId,
    routeKind,
    onDiffPanelOpen,
    reserveTitleBarControlInset = true,
    forceExpandedMobileComposer = false,
    embeddedSideChat = false,
    embeddedPanelMaximized = false,
    hideWorkspaceHeader = false,
    projectScriptsPortalTarget = null,
    chatColumnHeader = null,
    agentSurfaces = false,
    chatTransitionPhase,
    chatTransitionExpired,
    onChatTransitionSettle,
  } = props;
  const requestedArtifactId = routeKind === "server" ? (props.artifactId ?? null) : null;
  const agentId = routeKind === "server" ? (props.agentId ?? null) : null;
  const chatViewRootRef = useRef<HTMLDivElement | null>(null);
  const draftId = routeKind === "draft" ? props.draftId : null;
  const handleNewThread = useNewThreadHandler();
  const routeThreadRef = useMemo(
    () => scopeThreadRef(environmentId, threadId),
    [environmentId, threadId],
  );
  const routeServerThreadRef = routeKind === "server" ? routeThreadRef : null;
  useEffect(() => {
    if (routeKind !== "server" || embeddedSideChat) return;
    return retainBackgroundScope(environmentId, { type: "thread", threadId });
  }, [embeddedSideChat, environmentId, routeKind, threadId]);
  const routeServerThreadShell = useThreadShell(routeServerThreadRef);
  const routeServerThreadDetail = useThreadDetail(routeServerThreadRef);
  const routeServerThreadStatus = useThreadStatus(routeServerThreadRef);
  const routeEnvironmentThreadState = useEnvironmentThread(
    routeKind === "server" ? environmentId : null,
    routeKind === "server" ? threadId : null,
  );
  const inferredThreadSyncPhase = resolveThreadSyncPhase({
    detailExists: routeServerThreadDetail !== null,
    shellExists: routeServerThreadShell !== null,
    status: routeServerThreadStatus,
  });
  // Full-page routes already compute this phase, while embedded side chats do
  // not pass route props. Falling back to the same authoritative thread state
  // gives both surfaces identical loading and catch-up behavior.
  const threadSyncPhase =
    routeKind === "server"
      ? props.threadSyncPhase === undefined
        ? inferredThreadSyncPhase
        : props.threadSyncPhase
      : null;
  const threadDetailLoading = threadSyncPhase === "loading";
  // Only the no-detail phase blocks submission. Once the bounded snapshot is
  // present, the server remains authoritative for the command even while this
  // client applies replay events. Holding the composer through that replay
  // made startup latency user-visible as a thread that could not be answered.
  const threadCatchingUp = threadSyncBlocksSend(threadSyncPhase);
  const routeThreadKey = useMemo(() => scopedThreadKey(routeThreadRef), [routeThreadRef]);
  const routeEnvironment = useEnvironment(environmentId);
  const environmentLabelsById = useEnvironmentLabelsById();
  // A thread on a host we cannot reach reports last-known state, not live
  // state. An unknown environment is treated as reachable so nothing changes
  // for the ordinary local case.
  // Display only, so a brief reconnect does not flash working rows as stale.
  const threadEnvironmentUnreachable = useConnectionLossShown(routeEnvironment?.connection);
  const primaryEnvironment = usePrimaryEnvironment();
  const refreshServerProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const consumeProviderUsageReset = useAtomCommand(serverEnvironment.consumeProviderUsageReset, {
    reportFailure: false,
  });
  const startHostRepair = useAtomCommand(serverEnvironment.startHostRepair, {
    reportFailure: false,
  });
  /** An account added from the composer whose first sign-in is still open. */
  const newClaudeAccountLoginRef = useRef<ProviderInstanceId | null>(null);
  const requestProviderAccountSwitchRef = useRef<(instanceId: ProviderInstanceId) => void>(
    () => undefined,
  );
  const providerUsageRefreshRpcRef = useRef<(instanceId: ProviderInstanceId) => Promise<void>>(
    async () => undefined,
  );
  const providerUsageRefreshCoordinatorRef = useRef(
    createProviderUsageRefreshCoordinator({
      refresh: (instanceId) => providerUsageRefreshRpcRef.current(instanceId),
    }),
  );
  const openTerminal = useAtomCommand(terminalEnvironment.open, "terminal open");
  const writeTerminal = useAtomCommand(terminalEnvironment.write, "terminal write");
  const closeTerminalMutation = useAtomCommand(terminalEnvironment.close, "terminal close");
  const refreshThreadPlanCommand = useAtomCommand(threadEnvironment.refreshPlan, "plan refresh");
  const createThread = useAtomCommand(threadEnvironment.create, { reportFailure: false });
  const deleteThread = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const updateThreadMetadata = useAtomCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const removeQueuedMessage = useAtomCommand(threadEnvironment.removeQueuedMessage, {
    reportFailure: false,
  });
  const sendQueuedMessageNow = useAtomCommand(threadEnvironment.sendQueuedMessageNow, {
    reportFailure: false,
  });
  const startThreadTurn = useAtomCommand(threadEnvironment.enqueueTurn, { reportFailure: false });
  const {
    forkThread: forkThreadAction,
    promoteSideChat: promoteSideChatAction,
    archiveThread: archiveThreadAction,
  } = useThreadActions();
  const interruptThreadTurn = useAtomCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const promoteQueuedThreadTurns = useAtomCommand(threadEnvironment.promoteQueuedTurns, {
    reportFailure: false,
  });
  const queuedMessagePromotionPhasesRef = useRef<QueuedMessagePromotionPhases>({});
  const [queuedMessagePromotionPhases, setQueuedMessagePromotionPhases] =
    useState<QueuedMessagePromotionPhases>({});
  const stopThreadSession = useAtomCommand(threadEnvironment.stopSession, {
    reportFailure: false,
  });
  const stopThreadTask = useAtomCommand(threadEnvironment.stopTask, { reportFailure: false });
  const revertThreadCheckpoint = useAtomCommand(threadEnvironment.revertCheckpoint, {
    reportFailure: false,
  });
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const closePreview = useAtomCommand(previewEnvironment.close, "preview close");
  const reportPreviewActivity = useAtomCommand(previewEnvironment.reportActivity, {
    reportFailure: false,
  });
  const retryEnvironment = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  const composerDraftTarget: ScopedThreadRef | DraftId =
    routeKind === "server" ? routeThreadRef : props.draftId;
  const transcriptionOwnerKey =
    typeof composerDraftTarget === "string"
      ? `draft:${composerDraftTarget}`
      : `thread:${scopedThreadKey(composerDraftTarget)}`;
  const draftThread = useComposerDraftStore((store) =>
    routeKind === "server"
      ? store.getDraftSessionByRef(routeThreadRef)
      : draftId
        ? store.getDraftSession(draftId)
        : null,
  );
  const recentServerThread = useThread(routeThreadRef, { waitForShell: draftThread !== null });
  const {
    serverThread,
    hasOlderThreadHistory,
    olderHistoryMessageCount,
    olderHistoryLoading,
    loadOlderThreadHistory,
  } = useChatThreadHistory({
    routeKind,
    environmentId,
    threadId,
    routeThreadKey,
    recentServerThread,
    initialHistoryWindow: routeEnvironmentThreadState.history ?? null,
  });
  const loadingServerThread = useMemo(
    () =>
      threadDetailLoading && routeServerThreadShell
        ? buildLoadingThreadFromShell(routeServerThreadShell)
        : null,
    [routeServerThreadShell, threadDetailLoading],
  );
  const activeServerThread = serverThread ?? loadingServerThread;
  const showProviderUsageBar = useUiStateStore((store) => store.showProviderUsageBar);
  const chatOverviewPanelCollapsed = useUiStateStore((store) => store.chatOverviewPanelCollapsed);
  const setChatOverviewPanelCollapsed = useUiStateStore(
    (store) => store.setChatOverviewPanelCollapsed,
  );
  const [chatMainPaneEl, setChatMainPaneEl] = useState<HTMLDivElement | null>(null);
  const [overviewPanelWidth, setOverviewPanelWidth] = useState<number | null>(null);
  const recordProviderUsage = useProviderUsageStore((store) => store.record);
  const settings = useEnvironmentSettings(environmentId);
  // New-thread defaults live in the primary environment's settings.json (the
  // settings UI never writes to remote environments), so read them from the
  // primary server rather than the thread's environment.
  const primaryServerSettings = useAtomValue(primaryServerSettingsAtom);
  const setStickyComposerModelSelection = useComposerDraftStore(
    (store) => store.setStickyModelSelection,
  );
  const timestampFormat = settings.timestampFormat;
  const autoOpenPlanSidebar = settings.autoOpenPlanSidebar;
  const navigate = useNavigate();
  const { resolvedTheme, diffThemeName } = useTheme();
  // Granular store selectors — avoid subscribing to prompt changes.
  const composerRuntimeMode = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.runtimeMode ?? null,
  );
  const composerInteractionMode = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.interactionMode ?? null,
  );
  const composerActiveProvider = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.activeProvider ?? null,
  );
  const composerDraftModelState = useComposerDraftModelState(composerDraftTarget);
  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);
  const addComposerDraftImages = useComposerDraftStore((store) => store.addImages);
  const setComposerDraftModelSelection = useComposerDraftStore((store) => store.setModelSelection);
  const setComposerDraftRuntimeMode = useComposerDraftStore((store) => store.setRuntimeMode);
  const setComposerDraftInteractionMode = useComposerDraftStore(
    (store) => store.setInteractionMode,
  );
  const clearComposerDraftContent = useComposerDraftStore((store) => store.clearComposerContent);
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const getDraftSessionByLogicalProjectKey = useComposerDraftStore(
    (store) => store.getDraftSessionByLogicalProjectKey,
  );
  const getDraftSession = useComposerDraftStore((store) => store.getDraftSession);
  const setLogicalProjectDraftThreadId = useComposerDraftStore(
    (store) => store.setLogicalProjectDraftThreadId,
  );
  const promptRef = useRef("");
  const composerImagesRef = useRef<ComposerImageAttachment[]>([]);
  const composerTerminalContextsRef = useRef<TerminalContextDraft[]>([]);
  const composerElementContextsRef = useRef<ElementContextDraft[]>([]);
  const localComposerRef = useRef<ChatComposerHandle | null>(null);
  const sharedComposerRef = useComposerHandleContext();
  // The command palette intentionally owns the main chat's composer handle.
  // Reusing that ref in the recursively mounted side chat lets the last
  // composer to mount steal focus/reset/transcription calls from the other.
  const composerRef = embeddedSideChat ? localComposerRef : (sharedComposerRef ?? localComposerRef);
  const [isFileDragOverTimeline, setIsFileDragOverTimeline] = useState(false);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const chatAuxDialogsRef = useRef<ChatAuxDialogsHandle | null>(null);
  const expandedImageDraftTarget = useRef<ScopedThreadRef | DraftId | null>(null);
  const currentImageDraftTarget = useRef(composerDraftTarget);
  const [optimisticUserMessages, setOptimisticUserMessages] = useState<ChatMessage[]>([]);
  const optimisticUserMessagesRef = useRef(optimisticUserMessages);
  useLayoutEffect(() => {
    optimisticUserMessagesRef.current = optimisticUserMessages;
  }, [optimisticUserMessages]);
  const [localDraftErrorsByDraftId, setLocalDraftErrorsByDraftId] = useState<
    Record<string, LocalThreadErrorEntry>
  >({});
  const [localServerErrorsByThreadKey, setLocalServerErrorsByThreadKey] = useState<
    Record<string, LocalThreadErrorEntry>
  >({});
  const [dismissedServerErrorsByThreadKey, setDismissedServerErrorsByThreadKey] = useState<
    Record<string, string>
  >({});
  const [isConnecting, _setIsConnecting] = useState(false);
  const [isRevertingCheckpoint, setIsRevertingCheckpoint] = useState(false);
  const [hostRepairStartingErrorKey, setHostRepairStartingErrorKey] = useState<string | null>(null);
  const [hostRepairStartedErrorKey, setHostRepairStartedErrorKey] = useState<string | null>(null);
  const resolvePushToTalkTerminalTargetRef = useRef<
    (eventTarget: EventTarget | null) => PushToTalkTerminalTarget | null
  >(() => null);
  const writePushToTalkTranscriptRef = useRef<
    (target: PushToTalkTerminalTarget, transcript: string) => Promise<void>
  >(() => Promise.resolve());
  const setThreadErrorRef = useRef<(targetThreadId: ThreadId | null, error: string | null) => void>(
    () => undefined,
  );
  const shouldUsePlanSidebarSheet = useMediaQuery(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);
  const hasCoarsePointer = useMediaQuery({ pointer: "coarse" });
  const isPhonePortraitViewport = useMediaQuery(THIN_PORTRAIT_MOBILE_MEDIA_QUERY);
  const usesOnScreenKeyboard = useOnScreenKeyboard();
  const appVoiceCaptureEnabled = shouldOfferAppVoiceCapture({
    isDesktopElectron: isElectron,
    hasCoarsePointer,
    // Must match the button's own availability check. If this one says no, the
    // push-to-talk effect never arms and the microphone renders as a control
    // that does nothing at all.
    hasAudioCapture:
      typeof MediaRecorder !== "undefined" &&
      typeof navigator !== "undefined" &&
      typeof navigator.mediaDevices?.getUserMedia === "function",
  });
  // Tracks whether the user explicitly dismissed the sidebar for the active turn.
  const planSidebarDismissedForTurnRef = useRef<string | null>(null);
  // When set, the thread-change reset effect will open the sidebar instead of closing it.
  // Used by "Implement in a new thread" to carry the sidebar-open intent across navigation.
  const planSidebarOpenOnNextThreadRef = useRef(false);
  const [terminalFocusRequestId, setTerminalFocusRequestId] = useState(0);
  const [pullRequestDialogState, setPullRequestDialogState] =
    useState<PullRequestDialogState | null>(null);
  const [terminalUiLaunchContext, setTerminalUiLaunchContext] =
    useState<TerminalLaunchContext | null>(null);
  const [attachmentPreviewHandoffByMessageId, setAttachmentPreviewHandoffByMessageId] = useState<
    Record<string, string[]>
  >({});
  const [pendingServerThreadEnvMode, setPendingServerThreadEnvMode] =
    useState<DraftThreadEnvMode | null>(null);
  const [pendingServerThreadBranch, setPendingServerThreadBranch] = useState<string | null>();
  const [
    pendingServerThreadStartFromOriginByThreadId,
    setPendingServerThreadStartFromOriginByThreadId,
  ] = useState<Record<string, boolean>>({});
  const [lastInvokedScriptByProjectId, setLastInvokedScriptByProjectId] = useLocalStorage(
    LAST_INVOKED_SCRIPT_BY_PROJECT_KEY,
    {},
    LastInvokedScriptByProjectSchema,
  );
  const legendListRef = useRef<LegendListRef | null>(null);
  const [composerOverlayElement, setComposerOverlayElement] = useState<HTMLDivElement | null>(null);
  const [composerOverlayHeight, setComposerOverlayHeight] = useState(0);
  const [phoneComposerFocused, setPhoneComposerFocused] = useState(false);
  const [phoneVisualViewportBottomInset, setPhoneVisualViewportBottomInset] = useState(0);
  const floatingFooterBottomInset = composerViewportBottomInset({
    composerHeight: composerOverlayHeight,
    keyboardInset: phoneVisualViewportBottomInset,
  });
  const isAtEndRef = useRef(true);
  const attachmentPreviewHandoffByMessageIdRef = useRef<Record<string, string[]>>({});
  const attachmentPreviewPromotionInFlightByMessageIdRef = useRef<Record<string, true>>({});
  const sendInFlightRef = useRef(false);
  const composerSendScopeRef = useRef(0);
  /**
   * A send the user made before the thread had finished loading or the socket
   * had reconnected. Held rather than refused, then replayed by the flush
   * effect below — waiting ten seconds for a spinner before you are allowed
   * to type is the thing being fixed.
   */
  const deferredSendOriginRef = useRef<{
    readonly origin: OrchestrationMessageInputOrigin | undefined;
    readonly threadKey: string | null;
    readonly allowEmptyResume?: boolean | undefined;
    readonly promptOverride?: string | undefined;
  } | null>(null);
  const draftThreadPersistedRef = useRef(false);
  const persistDraftThreadPromiseRef = useRef<Promise<boolean> | null>(null);
  const activeThreadIdRef = useRef(threadId);
  useLayoutEffect(() => {
    activeThreadIdRef.current = threadId;
  }, [threadId]);
  const terminalUiOpenByThreadRef = useRef<Record<string, boolean>>({});

  useLayoutEffect(() => {
    if (!composerOverlayElement) return;

    const updateHeight = () => {
      const nextHeight = Math.ceil(composerOverlayElement.getBoundingClientRect().height);
      if (nextHeight <= 0) return;
      setComposerOverlayHeight((currentHeight) =>
        currentHeight === nextHeight ? currentHeight : nextHeight,
      );
    };

    updateHeight();
    if (typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver(updateHeight);
    observer.observe(composerOverlayElement);
    return () => observer.disconnect();
  }, [composerOverlayElement]);

  useEffect(() => {
    if (!isPhonePortraitViewport || !composerOverlayElement) {
      setPhoneComposerFocused(false);
      return;
    }

    let blurFrame: number | null = null;
    const syncFocus = () => {
      const activeElement = document.activeElement;
      setPhoneComposerFocused((previouslyFocused) =>
        resolvePhoneComposerFocus({
          withinComposer:
            activeElement instanceof Element && composerOverlayElement.contains(activeElement),
          editable:
            activeElement instanceof Element &&
            activeElement.matches(TYPE_TO_FOCUS_EDITABLE_SELECTOR),
          previouslyFocused,
        }),
      );
    };
    const onFocusIn = () => {
      if (blurFrame !== null) window.cancelAnimationFrame(blurFrame);
      syncFocus();
    };
    const onFocusOut = () => {
      if (blurFrame !== null) window.cancelAnimationFrame(blurFrame);
      blurFrame = window.requestAnimationFrame(() => {
        blurFrame = null;
        syncFocus();
      });
    };

    composerOverlayElement.addEventListener("focusin", onFocusIn);
    composerOverlayElement.addEventListener("focusout", onFocusOut);
    syncFocus();
    return () => {
      if (blurFrame !== null) window.cancelAnimationFrame(blurFrame);
      composerOverlayElement.removeEventListener("focusin", onFocusIn);
      composerOverlayElement.removeEventListener("focusout", onFocusOut);
    };
  }, [composerOverlayElement, isPhonePortraitViewport]);

  useLayoutEffect(() => {
    if (!isPhonePortraitViewport || !composerOverlayElement) {
      setPhoneVisualViewportBottomInset(0);
      return;
    }

    const visualViewport = window.visualViewport;
    let pendingFrame: number | null = null;
    let lastResetOffsetTop = 0;
    const applyInset = () => {
      pendingFrame = null;
      const paneBottom =
        composerOverlayElement.parentElement?.getBoundingClientRect().bottom ?? window.innerHeight;
      setPhoneVisualViewportBottomInset((currentInset) =>
        visualViewport
          ? resolvePhoneKeyboardInset({
              paneBottom,
              visualViewportHeight: visualViewport.height,
              visualViewportOffsetTop: resolveVisualViewportTopInRectSpace({
                visualViewportOffsetTop: visualViewport.offsetTop,
                documentTop: document.documentElement.getBoundingClientRect().top,
                scrollY: window.scrollY,
              }),
              composerFocused: phoneComposerFocused,
              currentInset,
            })
          : 0,
      );
    };
    const scheduleInsetUpdate = () => {
      // Typing in a focused contentEditable on iOS Safari transiently pans
      // visualViewport.offsetTop even though the app shell is fixed-height
      // (100dvh overflow-hidden) and the composer is already lifted above the
      // keyboard. Resetting scrollY=0 before reading the inset on the next
      // animation frame stops the marginBottom <-> visualViewport tug-of-war.
      if (visualViewport) {
        if (visualViewport.offsetTop <= 0.5) {
          lastResetOffsetTop = 0;
        } else if (
          phoneComposerFocused &&
          !composerOverlayElement.querySelector('[data-chat-composer-pending-surface="true"]') &&
          visualViewport.scale <= 1.01 &&
          visualViewport.offsetTop !== lastResetOffsetTop &&
          document.documentElement.scrollHeight <= window.innerHeight + 1
        ) {
          lastResetOffsetTop = visualViewport.offsetTop;
          window.scrollTo(0, 0);
        }
      }
      if (pendingFrame !== null) return;
      pendingFrame = window.requestAnimationFrame(applyInset);
    };

    applyInset();
    visualViewport?.addEventListener("resize", scheduleInsetUpdate);
    visualViewport?.addEventListener("scroll", scheduleInsetUpdate);
    window.addEventListener("resize", scheduleInsetUpdate);
    return () => {
      if (pendingFrame !== null) window.cancelAnimationFrame(pendingFrame);
      visualViewport?.removeEventListener("resize", scheduleInsetUpdate);
      visualViewport?.removeEventListener("scroll", scheduleInsetUpdate);
      window.removeEventListener("resize", scheduleInsetUpdate);
    };
  }, [composerOverlayElement, isPhonePortraitViewport, phoneComposerFocused]);

  const terminalUiState = useTerminalUiStateStore((state) =>
    selectThreadTerminalUiState(state.terminalUiStateByThreadKey, routeThreadRef),
  );
  const storeSetMainSurface = useTerminalUiStateStore((state) => state.setMainSurface);
  const storeSetTerminalFullscreen = useTerminalUiStateStore(
    (state) => state.setTerminalFullscreen,
  );
  const terminalMainSurfaceActive = !agentSurfaces && terminalUiState.mainSurface === "terminal";
  const phoneTerminalLayout = useMediaQuery(PHONE_TERMINAL_LAYOUT_MEDIA_QUERY);
  const terminalFullscreen = resolveTerminalModeFullscreen({
    phoneLayout: phoneTerminalLayout,
    storedFullscreen: terminalUiState.terminalFullscreen,
  });
  const storeSplitTerminal = useTerminalUiStateStore((s) => s.splitTerminal);
  const storeSplitTerminalVertical = useTerminalUiStateStore((s) => s.splitTerminalVertical);
  const storeNewTerminal = useTerminalUiStateStore((s) => s.newTerminal);
  const storeSetActiveTerminal = useTerminalUiStateStore((s) => s.setActiveTerminal);
  const storeCloseTerminal = useTerminalUiStateStore((s) => s.closeTerminal);
  const storeRejectPendingTerminalOpen = useTerminalUiStateStore(
    (state) => state.rejectPendingTerminalOpen,
  );

  const fallbackDraftProjectRef = draftThread
    ? scopeProjectRef(draftThread.environmentId, draftThread.projectId)
    : null;
  const fallbackDraftProject = useProject(fallbackDraftProjectRef);
  const localDraftError = activeServerThread
    ? null
    : ((draftId ? localDraftErrorsByDraftId[draftId]?.message : null) ?? null);
  const localServerErrorEntry = localServerErrorsByThreadKey[routeThreadKey];
  // Draft errors are keyed by draftId while server errors are keyed by thread
  // key, so a pending draft entry must migrate when the server thread loads or
  // a failed send would silently disappear on promotion. When both keys hold
  // an entry, the most recent write wins.
  useEffect(() => {
    if (!activeServerThread || !draftId) {
      return;
    }
    const pendingDraftEntry = localDraftErrorsByDraftId[draftId];
    if (pendingDraftEntry === undefined) {
      return;
    }
    setLocalDraftErrorsByDraftId((existing) => {
      if (existing[draftId] === undefined) {
        return existing;
      }
      const next = { ...existing };
      delete next[draftId];
      return next;
    });
    setLocalServerErrorsByThreadKey((existing) => {
      const currentEntry = existing[routeThreadKey];
      if (
        currentEntry !== undefined &&
        (currentEntry.at > pendingDraftEntry.at ||
          currentEntry.message === pendingDraftEntry.message)
      ) {
        return existing;
      }
      return {
        ...existing,
        [routeThreadKey]: pendingDraftEntry,
      };
    });
  }, [activeServerThread, draftId, localDraftErrorsByDraftId, routeThreadKey]);
  const localDraftThread = useMemo(
    () =>
      draftThread
        ? buildLocalDraftThread(
            threadId,
            draftThread,
            fallbackDraftProject?.defaultModelSelection ?? NO_PROVIDER_MODEL_SELECTION,
          )
        : undefined,
    [draftThread, fallbackDraftProject?.defaultModelSelection, threadId],
  );
  // Promotion is data-driven: the draft route keeps rendering while the
  // server thread (same pre-allocated ref) starts, so live state must not
  // depend on which route is mounted.
  const isServerThread = activeServerThread !== null;
  const activeThread = activeServerThread ?? localDraftThread;
  const activeThreadKey = activeThread
    ? scopedThreadKey(scopeThreadRef(activeThread.environmentId, activeThread.id))
    : null;
  const activeThreadKeyRef = useRef(activeThreadKey);
  useLayoutEffect(() => {
    activeThreadKeyRef.current = activeThreadKey;
  }, [activeThreadKey]);
  const chatViewMountedRef = useRef(false);
  useEffect(() => {
    chatViewMountedRef.current = true;
    return () => {
      chatViewMountedRef.current = false;
    };
  }, []);

  const activeQueuedMessagePromotionState = activeThreadKey
    ? queuedMessagePromotionPhases[activeThreadKey]
    : undefined;
  const queuedMessagePromotionInFlight = activeQueuedMessagePromotionState !== undefined;
  const activeEnvironment = useEnvironment(activeThread?.environmentId ?? null);
  const activeThreadEnvironmentProviders =
    activeEnvironment?.serverConfig?.providers ?? EMPTY_PROVIDERS;
  const activeThreadProviderAuthStatus = resolveThreadProviderAuthStatus({
    instanceId:
      activeThread?.session?.providerInstanceId ?? activeThread?.modelSelection.instanceId ?? null,
    providers: activeThreadEnvironmentProviders,
  });
  const activeProviderAuthenticationPaused = isProviderAuthenticationPauseActive({
    sessionStatus: activeThread?.session?.status,
    sessionLastError: activeThread?.session?.lastError,
    providerAuthStatus: activeThreadProviderAuthStatus,
  });
  // Only this client's own failures are errors. A provider's lands on the
  // session, and the thread shows it as a pause.
  const threadError = activeProviderAuthenticationPaused
    ? null
    : isServerThread
      ? resolveVisibleServerThreadError(localServerErrorEntry, null)
      : localDraftError;
  const hostRepairFailure = threadError ?? activeServerThread?.session?.lastError ?? null;
  const hostRepairErrorKey =
    isServerThread && hostRepairFailure && isHostRepairEligibleThreadError(hostRepairFailure)
      ? `${routeThreadKey}:${activeServerThread?.session?.updatedAt ?? "local"}:${hostRepairFailure}`
      : null;
  const runtimeMode = composerRuntimeMode ?? activeThread?.runtimeMode ?? DEFAULT_RUNTIME_MODE;
  const interactionMode =
    composerInteractionMode ?? activeThread?.interactionMode ?? DEFAULT_INTERACTION_MODE;
  // `interactionMode` above is the *staged* composer value — it changes the
  // instant the picker is touched, which is what the composer should render.
  // Agent continuation must not read it. Agent mode only governs a thread once it
  // has actually been applied (via Apply, or by the first send of a local draft
  // creating the thread with it), so keying the loop off the staged value made
  // merely picking "Agent" start sending with no configuration update at all.
  const appliedInteractionMode = activeThread?.interactionMode ?? DEFAULT_INTERACTION_MODE;
  const isLocalDraftThread = !isServerThread && localDraftThread !== undefined;
  const canCheckoutPullRequestIntoThread = isLocalDraftThread;
  const activeThreadId = activeThread?.id ?? null;
  const runningTerminalIds = useThreadRunningTerminalIds({
    environmentId: activeThread?.environmentId ?? null,
    threadId: activeThreadId,
  });
  const activeThreadKnownSessionsRaw = useKnownTerminalSessions({
    environmentId: activeThread?.environmentId ?? null,
    threadId: activeThreadId,
  });
  const activeThreadKnownSessions = useMemo(() => {
    if (activeThreadId === null) {
      return [];
    }
    return activeThreadKnownSessionsRaw.filter(
      (session) => session.target.threadId === activeThreadId,
    );
  }, [activeThreadId, activeThreadKnownSessionsRaw]);
  const activeServerOrderedTerminalIds = useMemo(
    () => activeThreadKnownSessions.map((session) => session.target.terminalId),
    [activeThreadKnownSessions],
  );
  const activeKnownTerminalIds = useMemo(
    () => [...new Set([...activeServerOrderedTerminalIds, ...terminalUiState.terminalIds])],
    [activeServerOrderedTerminalIds, terminalUiState.terminalIds],
  );
  const activeTerminalLabelsById = useMemo(() => {
    const labels = new Map<string, string>();
    for (const session of activeThreadKnownSessions) {
      labels.set(
        session.target.terminalId,
        resolveTerminalSessionLabel(session.target.terminalId, session.state.summary),
      );
    }
    return labels;
  }, [activeThreadKnownSessions]);
  const activeTerminalActivity = useMemo(
    () => deriveWorkingTerminalActivity(activeThreadKnownSessions),
    [activeThreadKnownSessions],
  );
  const activeThreadRef = useMemo(
    () => (activeThread ? scopeThreadRef(activeThread.environmentId, activeThread.id) : null),
    [activeThread],
  );
  // Fullscreen is a multi-pane affordance: once a single terminal remains the
  // layout drops back so the pane never sits maximised with nothing to hide.
  // A phone is exempt. There the tabbed layout is the only readable one, and a
  // phone is usually down to exactly one terminal -- so this rule fired on the
  // common case and kept pulling terminal mode back out of full screen.
  useEffect(() => {
    if (
      !phoneTerminalLayout &&
      terminalFullscreen &&
      activeThreadRef &&
      terminalUiState.terminalIds.length <= 1
    ) {
      storeSetTerminalFullscreen(activeThreadRef, false);
    }
  }, [
    activeThreadRef,
    phoneTerminalLayout,
    storeSetTerminalFullscreen,
    terminalFullscreen,
    terminalUiState.terminalIds.length,
  ]);
  const runPushToTalkTerminalWrite = useAtomCommand(terminalEnvironment.write, "terminal write");
  useLayoutEffect(() => {
    resolvePushToTalkTerminalTargetRef.current = (eventTarget) => {
      if (!activeThreadRef) return null;
      const targetNode = eventTarget instanceof Node ? eventTarget : document.activeElement;
      const targetElement =
        targetNode instanceof Element ? targetNode : (targetNode?.parentElement ?? null);
      const paneTerminalId = targetElement
        ?.closest("[data-terminal-pane-id]")
        ?.getAttribute("data-terminal-pane-id");
      const terminalId = paneTerminalId || terminalUiState.activeTerminalId;
      if (
        !shouldRouteTranscriptToTerminal({
          targetWithinTerminalSurface: Boolean(targetElement?.closest("[data-terminal-owner]")),
          terminalMainSurfaceActive,
          activeTerminalId: terminalId,
        })
      ) {
        return null;
      }
      return {
        environmentId: activeThreadRef.environmentId,
        threadId: activeThreadRef.threadId,
        terminalId,
      };
    };
    writePushToTalkTranscriptRef.current = async (target, transcript) => {
      const result = await runPushToTalkTerminalWrite({
        environmentId: target.environmentId,
        input: { threadId: target.threadId, terminalId: target.terminalId, data: transcript },
      });
      if (result._tag === "Failure") {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Transcript not delivered",
            description: "The transcribed text could not be typed into the terminal.",
          }),
        );
      }
    };
  }, [
    activeThreadRef,
    runPushToTalkTerminalWrite,
    terminalMainSurfaceActive,
    terminalUiState.activeTerminalId,
  ]);
  const persistComposerModelDefaults = shouldPersistComposerModelDefaults({
    embeddedSideChat,
    threadIsSideChat: activeThread?.isSideChat === true,
  });
  const startupResumePendingByThreadKey = useStartupResumeStore(
    (state) => state.pendingStartedAtByThreadKey,
  );
  const [closingSideChatThreadIds, setClosingSideChatThreadIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [promotingSideChatThreadId, setPromotingSideChatThreadId] = useState<string | null>(null);
  const activeEnvironmentShell = useEnvironmentQuery(
    activeThreadRef ? environmentShell.stateAtom(activeThreadRef.environmentId) : null,
  );
  const sideChatShellSnapshot =
    activeEnvironmentShell.data?.snapshot._tag === "Some"
      ? activeEnvironmentShell.data.snapshot.value
      : null;
  const sideChatShellThreads = sideChatShellSnapshot?.threads;
  const sideChatChildShells = useMemo(
    () =>
      activeThreadRef && sideChatShellThreads
        ? sideChatShellThreads
            .filter(
              (thread) =>
                thread.isSideChat === true &&
                thread.sideChatParentThreadId === activeThreadRef.threadId &&
                thread.archivedAt === null,
            )
            .map((thread) => scopeThreadShell(activeThreadRef.environmentId, thread))
        : [],
    [activeThreadRef, sideChatShellThreads],
  );
  const allSideChatChildren = useMemo(
    () =>
      sideChatChildShells.map((thread) => ({
        threadId: thread.id,
        title: sideChatDisplayTitle(thread.title),
      })),
    [sideChatChildShells],
  );
  const sideChatChildren = useMemo(
    () => allSideChatChildren.filter((thread) => !closingSideChatThreadIds.has(thread.threadId)),
    [allSideChatChildren, closingSideChatThreadIds],
  );
  const activeSideChatActivity = useMemo(() => {
    if (!activeThreadRef) return null;
    return (
      deriveWorkingSideChatsByParent(
        sideChatChildShells.filter((thread) => !closingSideChatThreadIds.has(thread.id)),
        startupResumePendingByThreadKey,
      ).get(sideChatParentActivityKey(activeThreadRef.environmentId, activeThreadRef.threadId)) ??
      null
    );
  }, [
    activeThreadRef,
    closingSideChatThreadIds,
    sideChatChildShells,
    startupResumePendingByThreadKey,
  ]);
  /**
   * A waiting-on-you request the user tagged onto this message. Sending the
   * message is what closes it out, so it is read here rather than in the card.
   */
  const waitingOnYouAttachment = useWaitingOnYouAttachment(activeThreadKey);
  const activeRightPanelKind = useRightPanelStore((state) =>
    selectActiveRightPanel(state.byThreadKey, activeThreadRef),
  );
  const rightPanelOpen = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, activeThreadRef).isOpen,
  );
  const rightPanelMaximizedSetting = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, activeThreadRef).maximized === true,
  );
  const rightPanelWidth = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, activeThreadRef).panelWidth,
  );
  const rightPanelSurfaces = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, activeThreadRef).surfaces,
  );
  const rightPanelSplitDirection = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, activeThreadRef).splitDirection === "vertical"
      ? ("vertical" as const)
      : ("horizontal" as const),
  );
  const rightPanelSplitRatio = useRightPanelStore((state) =>
    clampRightPanelSplitRatio(
      selectThreadRightPanelState(state.byThreadKey, activeThreadRef).splitRatio,
    ),
  );
  const activeRightPanelSurface = useRightPanelStore((state) =>
    selectActiveRightPanelSurface(state.byThreadKey, activeThreadRef),
  );
  const secondaryRightPanelSurface = useRightPanelStore((state) =>
    selectSecondaryRightPanelSurface(state.byThreadKey, activeThreadRef),
  );
  // Sheet/mobile layouts render only the primary surface; never treat a
  // hidden secondary surface as visible, open, or owning a browser/terminal.
  const visibleSecondaryRightPanelSurface = shouldUsePlanSidebarSheet
    ? null
    : secondaryRightPanelSurface;
  const diffOpen =
    activeRightPanelKind === "diff" || visibleSecondaryRightPanelSurface?.kind === "diff";
  const visibleRightPanelPreviewSurface =
    activeRightPanelSurface?.kind === "preview"
      ? activeRightPanelSurface
      : visibleSecondaryRightPanelSurface?.kind === "preview"
        ? visibleSecondaryRightPanelSurface
        : null;
  const visibleRightPanelTerminalSurface =
    activeRightPanelSurface?.kind === "terminal"
      ? activeRightPanelSurface
      : visibleSecondaryRightPanelSurface?.kind === "terminal"
        ? visibleSecondaryRightPanelSurface
        : null;
  const activePreviewState = useThreadPreviewState(activeThreadRef);
  const previewOwnerThreadRef = useMemo<ScopedThreadRef | null>(() => {
    if (!activeThreadRef) return null;
    if (activeThread?.isSideChat === true && activeThread.sideChatParentThreadId) {
      return {
        environmentId: activeThreadRef.environmentId,
        threadId: activeThread.sideChatParentThreadId,
      };
    }
    return activeThreadRef;
  }, [activeThread?.isSideChat, activeThread?.sideChatParentThreadId, activeThreadRef]);
  const ownerPreviewState = useThreadPreviewState(previewOwnerThreadRef);
  const serverTakenOverPreviewTabs = useMemo(
    () => takenOverPreviewTabs(Object.values(ownerPreviewState.sessions)),
    [ownerPreviewState.sessions],
  );
  const serverTakenOverPreviewKey = useMemo(
    () => serverTakenOverPreviewTabs.map((tab) => `${tab.threadId}:${tab.tabId}`).join(","),
    [serverTakenOverPreviewTabs],
  );
  const [optimisticallyHandedBackTabIds, setOptimisticallyHandedBackTabIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [isHandingBackPreviewTabs, setIsHandingBackPreviewTabs] = useState(false);
  useEffect(() => {
    setOptimisticallyHandedBackTabIds((current) => (current.size === 0 ? current : new Set()));
  }, [activeThreadKey, serverTakenOverPreviewKey]);
  const visibleTakenOverPreviewTabs = useMemo(
    () =>
      serverTakenOverPreviewTabs.filter((tab) => !optimisticallyHandedBackTabIds.has(tab.tabId)),
    [optimisticallyHandedBackTabIds, serverTakenOverPreviewTabs],
  );
  const handBackTakenOverPreviewTabs = useCallback(() => {
    if (
      !previewOwnerThreadRef ||
      visibleTakenOverPreviewTabs.length === 0 ||
      isHandingBackPreviewTabs
    ) {
      return;
    }
    const targets = [...visibleTakenOverPreviewTabs];
    setIsHandingBackPreviewTabs(true);
    setOptimisticallyHandedBackTabIds((current) => {
      const next = new Set(current);
      for (const tab of targets) next.add(tab.tabId);
      return next;
    });
    void Promise.all(
      targets.map((tab) =>
        reportPreviewActivity({
          environmentId: previewOwnerThreadRef.environmentId,
          input: {
            threadId: ThreadId.make(tab.threadId),
            tabId: tab.tabId,
            interacted: true,
            requestControl: "agent",
          },
        }),
      ),
    )
      .then((results) => {
        const failedIds = targets
          .filter((_, index) => results[index]?._tag === "Failure")
          .map((tab) => tab.tabId);
        if (failedIds.length > 0) {
          setOptimisticallyHandedBackTabIds((current) => {
            const next = new Set(current);
            for (const id of failedIds) next.delete(id);
            return next;
          });
        }
      })
      .finally(() => {
        setIsHandingBackPreviewTabs(false);
      });
  }, [
    isHandingBackPreviewTabs,
    previewOwnerThreadRef,
    reportPreviewActivity,
    visibleTakenOverPreviewTabs,
  ]);
  const focusTakenOverPreviewTab = useCallback(
    (tab: PreviewSessionSnapshot) => {
      if (!previewOwnerThreadRef) return;
      if (tab.simulator) {
        useRightPanelStore
          .getState()
          .openSimulator(previewOwnerThreadRef, { tabId: tab.tabId, simulator: tab.simulator });
      } else {
        useRightPanelStore.getState().openBrowser(previewOwnerThreadRef, tab.tabId);
      }
      setActivePreviewTab(previewOwnerThreadRef, tab.tabId);
    },
    [previewOwnerThreadRef],
  );
  // Flattened to a plain controller-per-tab map so the tab strip re-renders on
  // a controller change alone, not on every navigation or zoom the overlay
  // also carries.
  const pendingPreviewDownloadApprovals = useMemo(() => {
    const pending: DesktopPreviewOverlay["pendingDownloadApprovals"][number][] = [];
    for (const overlay of Object.values(activePreviewState.desktopByTabId)) {
      pending.push(...overlay.pendingDownloadApprovals);
    }
    return pending;
  }, [activePreviewState.desktopByTabId]);
  // A client with no desktop overlay (a phone) reads who drives each tab from
  // what the rendering desktop reported on it. Recomputed when that report
  // changes, not on every navigation that also replaces the tab's snapshot.
  const reportedPreviewControlKey = Object.values(activePreviewState.sessions)
    .map((session) => `${session.tabId}:${session.agentControl ?? "none"}`)
    .join(",");
  const previewControllerByTabId = useMemo(() => {
    const entries: Record<string, Pick<DesktopPreviewOverlay, "controller" | "agentActive">> = {};
    for (const session of Object.values(activePreviewState.sessions)) {
      if (session.agentControl === undefined || session.agentControl === "none") continue;
      entries[session.tabId] = previewControllerFromAgentControl(session.agentControl);
    }
    for (const [tabId, overlay] of Object.entries(activePreviewState.desktopByTabId)) {
      entries[tabId] = { controller: overlay.controller, agentActive: overlay.agentActive };
    }
    return entries;
  }, [activePreviewState.desktopByTabId, reportedPreviewControlKey]);
  const activePreviewMiniPlayer = usePreviewMiniPlayerStore((state) =>
    selectThreadPreviewMiniPlayer(state.byThreadKey, activeThreadRef),
  );
  const floatingPreviewTabIds = useMemo(() => {
    const tabIds = new Set<string>();
    if (activePreviewMiniPlayer) tabIds.add(activePreviewMiniPlayer.tabId);
    for (const [tabId, desktop] of Object.entries(activePreviewState.desktopByTabId)) {
      if (desktop.pictureInPicture) tabIds.add(tabId);
    }
    return tabIds;
  }, [activePreviewMiniPlayer, activePreviewState.desktopByTabId]);
  const panelTerminalIds = useMemo(
    () =>
      new Set(
        rightPanelSurfaces.flatMap((surface) =>
          surface.kind === "terminal" ? surface.terminalIds : [],
        ),
      ),
    [rightPanelSurfaces],
  );
  const previewPanelOpen =
    visibleRightPanelPreviewSurface !== null && isPreviewSupportedInRuntime();
  // When crossing from desktop inline panel into narrow sheet mode while the
  // panel is open, suppress mounting RightPanelSheet open on the transition
  // frame so Base UI never enters a 0->0 opacity close transition that strands
  // an invisible backdrop over the viewport.
  const [sheetEntryTransition, setSheetEntryTransition] = useState<{
    readonly prevSheetMode: boolean;
    readonly suppressOpen: boolean;
  }>(() => ({
    prevSheetMode: shouldUsePlanSidebarSheet,
    suppressOpen: false,
  }));
  let suppressSheetOpen = sheetEntryTransition.suppressOpen;
  if (sheetEntryTransition.prevSheetMode !== shouldUsePlanSidebarSheet) {
    const entering = !sheetEntryTransition.prevSheetMode && shouldUsePlanSidebarSheet;
    suppressSheetOpen = entering && rightPanelOpen;
    setSheetEntryTransition({
      prevSheetMode: shouldUsePlanSidebarSheet,
      suppressOpen: suppressSheetOpen,
    });
  } else if (sheetEntryTransition.suppressOpen && !rightPanelOpen) {
    suppressSheetOpen = false;
    setSheetEntryTransition({
      prevSheetMode: shouldUsePlanSidebarSheet,
      suppressOpen: false,
    });
  }
  useLayoutEffect(() => {
    if (suppressSheetOpen && rightPanelOpen && activeThreadRef) {
      useRightPanelStore.getState().close(activeThreadRef);
    }
  }, [activeThreadRef, rightPanelOpen, suppressSheetOpen]);
  const visibleRightPanelOpen =
    !embeddedSideChat && rightPanelOpen && !suppressSheetOpen && !terminalMainSurfaceActive;
  const canMaximizeRightPanel = visibleRightPanelOpen && !shouldUsePlanSidebarSheet;
  const rightPanelMaximized = canMaximizeRightPanel && rightPanelMaximizedSetting;
  const inlineRightPanelOwnsTitleBar = visibleRightPanelOpen && !shouldUsePlanSidebarSheet;
  const showWorkspaceHeader = !embeddedSideChat && !hideWorkspaceHeader;
  const focusedRightPanelThreadKeyRef = useRef<string | null>(null);

  // A side chat opened full-screen can open another, as its agent already can:
  // the server files the new one under the same main thread, and the fork
  // action opens it in that thread's panel.
  const sideChatAvailable =
    !embeddedSideChat && isServerThread && readEnvironmentSupportsSideChats(environmentId);

  const liveSideChatShellSequence =
    activeEnvironmentShell.data?.status === "live" && sideChatShellSnapshot
      ? sideChatShellSnapshot.snapshotSequence
      : null;
  useEffect(() => {
    if (!activeThreadRef) return;
    useRightPanelStore
      .getState()
      .reconcileSideChatSurfaces(activeThreadRef, sideChatChildren, liveSideChatShellSequence);
  }, [activeThreadRef, liveSideChatShellSequence, sideChatChildren]);

  useLayoutEffect(() => {
    const focus = resolveRightPanelThreadFocus(
      focusedRightPanelThreadKeyRef.current,
      activeThreadKey,
    );
    focusedRightPanelThreadKeyRef.current = focus.focusedThreadKey;
    // Arriving at a chat whose panel is open with nothing in it folds the
    // panel away; one opened empty while here stays (see rightPanelStore).
    if (activeThreadRef && focus.shouldCloseEmptyPanel) {
      useRightPanelStore.getState().closeEmptyOnFocus(activeThreadRef);
    }
  }, [activeThreadKey, activeThreadRef]);

  useEffect(() => {
    const presentThreadIds = new Set(allSideChatChildren.map((thread) => thread.threadId));
    setClosingSideChatThreadIds((current) =>
      retainClosingSideChatThreadIds(current, presentThreadIds),
    );
  }, [allSideChatChildren]);

  const simulatorSessionsSeenRef = useRef<SimulatorSessionsSeen | null>(null);
  useEffect(() => {
    if (!activeThreadRef) return;
    reconcileHydratedBrowserSurfaces(activeThreadRef, {
      serverEpoch: activePreviewState.serverEpoch,
      sessions: activePreviewState.sessions,
    });
    if (activePreviewState.serverEpoch === null) return;
    // A device an agent just booted opens here on the server; show it.
    const { seen, appeared } = resolveNewSimulatorSessions(simulatorSessionsSeenRef.current, {
      threadKey: scopedThreadKey(activeThreadRef),
      serverEpoch: activePreviewState.serverEpoch,
      sessions: Object.values(activePreviewState.sessions),
    });
    simulatorSessionsSeenRef.current = seen;
    const newest = appeared.at(-1);
    if (newest !== undefined) {
      useRightPanelStore.getState().openSimulator(activeThreadRef, newest);
    }
  }, [activePreviewState.serverEpoch, activePreviewState.sessions, activeThreadRef]);

  useEffect(() => {
    if (!activeThreadRef || !activePreviewMiniPlayer) return;
    const miniTabStillExists = Boolean(activePreviewState.sessions[activePreviewMiniPlayer.tabId]);
    const sameTabOpenInPanel =
      previewPanelOpen &&
      ((activeRightPanelSurface?.kind === "preview" &&
        activeRightPanelSurface.resourceId === activePreviewMiniPlayer.tabId) ||
        (visibleSecondaryRightPanelSurface?.kind === "preview" &&
          visibleSecondaryRightPanelSurface.resourceId === activePreviewMiniPlayer.tabId));
    if (!miniTabStillExists || sameTabOpenInPanel) {
      usePreviewMiniPlayerStore.getState().close(activeThreadRef);
    }
  }, [
    activePreviewMiniPlayer,
    activePreviewState.sessions,
    activeRightPanelSurface,
    activeThreadRef,
    previewPanelOpen,
    visibleSecondaryRightPanelSurface,
  ]);

  const planSidebarOpen =
    activeRightPanelKind === "plan" || visibleSecondaryRightPanelSurface?.kind === "plan";

  const activeLatestTurn = activeThread?.latestTurn ?? null;
  // The plan this thread's work implements outlives the turn that started it,
  // so an implementation thread keeps its plan after the first turn ends.
  const activeSourceProposedPlan =
    activeThread?.sourceProposedPlan ?? activeLatestTurn?.sourceProposedPlan;
  const activeThreadEnvironmentId = activeThread?.environmentId;
  const activeThreadIdForPlans = activeThread?.id;
  const sourcePlanThreadRef = useMemo(() => {
    const sourceThreadId = activeSourceProposedPlan?.threadId;
    if (
      !activeThreadEnvironmentId ||
      !sourceThreadId ||
      sourceThreadId === activeThreadIdForPlans
    ) {
      return null;
    }
    return scopeThreadRef(activeThreadEnvironmentId, sourceThreadId);
  }, [activeSourceProposedPlan?.threadId, activeThreadEnvironmentId, activeThreadIdForPlans]);
  const sourceThreadProposedPlans = useThreadProposedPlans(sourcePlanThreadRef);
  const threadPlanCatalog = useMemo<ThreadPlanCatalogEntry[]>(() => {
    if (!activeThread) {
      return [];
    }
    const entries: ThreadPlanCatalogEntry[] = [
      { id: activeThread.id, proposedPlans: activeThread.proposedPlans },
    ];
    if (sourcePlanThreadRef) {
      entries.push({
        id: sourcePlanThreadRef.threadId,
        proposedPlans: sourceThreadProposedPlans,
      });
    }
    return entries;
  }, [activeThread, sourcePlanThreadRef, sourceThreadProposedPlans]);
  const latestTurnSettled = isLatestTurnSettled(activeLatestTurn, activeThread?.session ?? null);
  const activeProjectRef = activeThread
    ? scopeProjectRef(activeThread.environmentId, activeThread.projectId)
    : null;
  const activeProject = useProject(activeProjectRef);
  const visibleProjectScripts = useMemo(
    () =>
      activeProject
        ? scriptsForThread(activeProject.scripts, activeProject.id, activeThreadId)
        : [],
    [activeProject, activeThreadId],
  );
  const openTerminalWithRollback = useCallback(
    async (
      threadRef: ScopedThreadRef,
      terminalId: string,
      input: TerminalOpenInput,
      rollbackSurface?: () => void,
    ) => {
      const result = await openTerminal({ environmentId: threadRef.environmentId, input });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        storeRejectPendingTerminalOpen(threadRef, terminalId);
        rollbackSurface?.();
      }
      return result;
    },
    [openTerminal, storeRejectPendingTerminalOpen],
  );
  const handleNewThreadInActiveProject = useCallback(() => {
    startNewThreadForProject(activeProjectRef, handleNewThread);
  }, [activeProjectRef, handleNewThread]);
  const persistLocalDraftThread = useCallback(
    (options?: { notify?: boolean }): Promise<boolean> => {
      if (draftThreadPersistedRef.current || isServerThread) {
        return Promise.resolve(true);
      }
      if (persistDraftThreadPromiseRef.current) {
        return persistDraftThreadPromiseRef.current;
      }
      if (
        !shouldCreateServerThreadForTerminalStart({
          isLocalDraftThread,
          isServerThread,
        }) ||
        !activeThread ||
        !activeProject
      ) {
        return Promise.resolve(false);
      }
      const notify = options?.notify !== false;
      const threadRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
      const persistedThreadId = activeThread.id;
      const promise = (async () => {
        const sendCtx = composerRef.current?.getSendContext();
        const modelSelection = resolveDraftThreadCreateModelSelection({
          composerModelSelection: sendCtx?.selectedModelSelection,
          projectDefaultModelSelection: activeProject.defaultModelSelection,
        });
        if (modelSelection === null) {
          if (notify) {
            toastManager.add(
              stackedThreadToast({
                type: "warning",
                title: "Could not save thread",
                description: "No model is configured, so this workspace was not stored.",
              }),
            );
          }
          return false;
        }
        const createResult = await createThread({
          environmentId,
          input: {
            threadId: persistedThreadId,
            projectId: activeProject.id,
            title: truncate(activeThread.title || "New thread"),
            modelSelection,
            runtimeMode,
            interactionMode,
            branch: activeThread.branch,
            worktreePath: activeThread.worktreePath,
            createdAt: activeThread.createdAt,
          },
        });
        if (activeThreadIdRef.current !== persistedThreadId) {
          return false;
        }
        if (createResult._tag === "Failure") {
          if (isAtomCommandInterrupted(createResult)) {
            return false;
          }
          const error = squashAtomCommandFailure(createResult);
          if (isThreadAlreadyExistsError(error)) {
            draftThreadPersistedRef.current = true;
            markPromotedDraftThreadByRef(threadRef);
            return true;
          }
          if (notify) {
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: "Could not save thread",
                description:
                  error instanceof Error ? error.message : "The terminal workspace was not stored.",
              }),
            );
          }
          return false;
        }
        draftThreadPersistedRef.current = true;
        markPromotedDraftThreadByRef(threadRef);
        return true;
      })();
      persistDraftThreadPromiseRef.current = promise;
      void promise.finally(() => {
        if (persistDraftThreadPromiseRef.current === promise) {
          persistDraftThreadPromiseRef.current = null;
        }
      });
      return promise;
    },
    [
      activeProject,
      activeThread,
      createThread,
      environmentId,
      interactionMode,
      isLocalDraftThread,
      isServerThread,
      runtimeMode,
    ],
  );
  useEffect(() => {
    draftThreadPersistedRef.current = false;
    persistDraftThreadPromiseRef.current = null;
  }, [threadId]);
  useEffect(() => {
    if (isServerThread) {
      draftThreadPersistedRef.current = true;
    }
  }, [isServerThread]);
  const persistLocalDraftThreadRef = useRef(persistLocalDraftThread);
  useLayoutEffect(() => {
    persistLocalDraftThreadRef.current = persistLocalDraftThread;
  }, [persistLocalDraftThread]);
  const handleMainSurfaceChange = useCallback(
    (surface: "chat" | "terminal") => {
      if (!routeThreadRef || agentSurfaces) {
        return;
      }
      // A thread with no terminals shows the launch pad instead of an
      // auto-opened shell, so the first switch never spawns anything.
      if (surface === "terminal") {
        requestTerminalGeometryActivation(routeThreadRef);
        setTerminalFocusRequestId((value) => value + 1);
      }
      storeSetMainSurface(routeThreadRef, surface);
      if (surface === "terminal") {
        void persistLocalDraftThreadRef.current();
      }
    },
    [agentSurfaces, routeThreadRef, storeSetMainSurface],
  );
  useEffect(() => {
    if (terminalMainSurfaceActive) {
      void persistLocalDraftThreadRef.current({ notify: false });
    }
  }, [terminalMainSurfaceActive]);
  const deferredCommands = useEnvironmentQuery(environmentShell.deferredAtom(environmentId));
  const pendingSends = useMemo(
    () =>
      (deferredCommands.data ?? []).filter(
        (entry) =>
          entry.command.type === "thread.turn.start" && entry.command.threadId === threadId,
      ),
    [deferredCommands.data, threadId],
  );
  const recoveredSendMessages = useMemo(
    () => pendingSendMessages(pendingSends, threadId),
    [pendingSends, threadId],
  );
  const outboxMessages = useMemo(
    () =>
      pendingSends.flatMap((entry): OfflineOutboxMessage[] =>
        !entry.accepted && entry.command.type === "thread.turn.start"
          ? [
              {
                id: entry.command.commandId,
                text: entry.command.message.text,
                attachmentCount: entry.command.message.attachments.length,
                savedAt: entry.enqueuedAt,
                error: entry.error,
                sent: entry.sent === true,
              },
            ]
          : [],
      ),
    [pendingSends],
  );
  const updateOutboxMessage = useAtomCommand(threadEnvironment.updateOutboxMessage);
  // Saved messages the user took back out, so the chip doesn't call them sent.
  const [removedOutboxIds, setRemovedOutboxIds] = useState<ReadonlySet<string>>(() => new Set());
  const outboxChipPhase = useOfflineOutboxChipPhase(outboxMessages, removedOutboxIds);
  const retryOutboxMessage = (commandId: string) =>
    void updateOutboxMessage({
      environmentId,
      input: { threadId, commandId: CommandId.make(commandId), action: "retry" },
    });
  const activeEnvironmentBootstrapComplete = activeEnvironmentShell.data?.snapshot._tag === "Some";
  const activeProjectKey = activeProject
    ? `${activeProject.environmentId}:${activeProject.workspaceRoot}`
    : null;
  const [pendingFileSurfaceIdsByProject, setPendingFileSurfaceIdsByProject] = useState<
    ReadonlyMap<string, ReadonlySet<string>>
  >(() => new Map());
  const [pendingCodePathsByThreadKey, setPendingCodePathsByThreadKey] = useState<
    ReadonlyMap<string, ReadonlySet<string>>
  >(() => new Map());
  const pendingCodePathsByThreadKeyRef = useRef(pendingCodePathsByThreadKey);
  useLayoutEffect(() => {
    pendingCodePathsByThreadKeyRef.current = pendingCodePathsByThreadKey;
  }, [pendingCodePathsByThreadKey]);
  const codeSurfaceSaveControlRef = useRef<{
    readonly pauseAutoSave: () => void;
    readonly resumeAutoSave: () => void;
    readonly discard: () => void;
  } | null>(null);
  const pendingFileSurfaceIds = useMemo(() => {
    const fileSet = activeProjectKey
      ? (pendingFileSurfaceIdsByProject.get(activeProjectKey) ?? EMPTY_PENDING_FILE_SURFACE_IDS)
      : EMPTY_PENDING_FILE_SURFACE_IDS;
    const codePendingCount = activeThreadKey
      ? (pendingCodePathsByThreadKey.get(activeThreadKey)?.size ?? 0)
      : 0;
    if (codePendingCount === 0) return fileSet;
    const combined = new Set(fileSet);
    combined.add("code");
    return combined;
  }, [
    activeProjectKey,
    activeThreadKey,
    pendingCodePathsByThreadKey,
    pendingFileSurfaceIdsByProject,
  ]);
  const clearCodePendingForThread = useCallback((threadKey: string) => {
    setPendingCodePathsByThreadKey((currentByThread) => {
      if (!currentByThread.has(threadKey)) return currentByThread;
      const nextByThread = new Map(currentByThread);
      nextByThread.delete(threadKey);
      return nextByThread;
    });
  }, []);
  const handleCodePendingChange = useCallback(
    (relativePath: string, pending: boolean) => {
      if (!activeThreadKey) return;
      setPendingCodePathsByThreadKey((currentByThread) => {
        const current = currentByThread.get(activeThreadKey) ?? EMPTY_PENDING_FILE_SURFACE_IDS;
        if (current.has(relativePath) === pending) return currentByThread;
        const next = new Set(current);
        if (pending) next.add(relativePath);
        else next.delete(relativePath);
        const nextByThread = new Map(currentByThread);
        if (next.size === 0) nextByThread.delete(activeThreadKey);
        else nextByThread.set(activeThreadKey, next);
        return nextByThread;
      });
    },
    [activeThreadKey],
  );
  const handleFilePendingChange = useCallback(
    (relativePath: string, pending: boolean) => {
      if (!activeProjectKey) return;
      setPendingFileSurfaceIdsByProject((currentByProject) => {
        const current = currentByProject.get(activeProjectKey) ?? EMPTY_PENDING_FILE_SURFACE_IDS;
        const surfaceId = `file:${relativePath}`;
        if (current.has(surfaceId) === pending) return currentByProject;
        const next = new Set(current);
        if (pending) next.add(surfaceId);
        else next.delete(surfaceId);
        const nextByProject = new Map(currentByProject);
        if (next.size === 0) nextByProject.delete(activeProjectKey);
        else nextByProject.set(activeProjectKey, next);
        return nextByProject;
      });
    },
    [activeProjectKey],
  );
  const configuredPreviewUrls = useMemo(
    () => getConfiguredPreviewUrls(visibleProjectScripts),
    [visibleProjectScripts],
  );

  useEffect(() => {
    if (!activeThreadRef || !activeEnvironmentBootstrapComplete) return;
    useRightPanelStore.getState().reconcileFileSurfaces(activeThreadRef, activeProject !== null);
  }, [activeEnvironmentBootstrapComplete, activeProject, activeThreadRef]);

  // Compute the list of environments this logical project spans, used to
  // drive the environment picker in BranchToolbar.
  const allProjects = useProjects();
  const primaryEnvironmentId = primaryEnvironment?.environmentId ?? null;
  const activeEnvironmentConnectionPhase = activeEnvironment?.connection.phase ?? "available";
  const composerEnvironment = routeEnvironment;
  const canReferenceLocalFiles = canReferenceLocalComposerFiles({
    hasDesktopPathResolver:
      typeof window !== "undefined" && typeof window.desktopBridge?.getPathForFile === "function",
    // Drafts do not have an active thread yet, so resolve against the route's
    // environment instead of the thread-derived environment.
    environmentTargetKind: composerEnvironment?.entry.target._tag ?? null,
  });
  const activeEnvironmentUnavailable =
    activeEnvironment !== null && activeEnvironmentConnectionPhase !== "connected";
  const canQueueLocalMessage = canQueueLocalMessageDuringReconnect({
    targetKind: activeEnvironment?.entry.target._tag ?? null,
    phase: activeEnvironmentConnectionPhase,
    threadDetailLoaded: activeThread !== null && !threadDetailLoading,
  });
  const showThreadSyncOverlay = threadDetailLoading && !activeEnvironmentUnavailable;
  const scrollToEndChipVisible =
    showScrollToBottom && !showThreadSyncOverlay && chatTransitionPhase === "visible";
  const activeEnvironmentUnavailableLabel = activeEnvironment?.label ?? null;
  const activeEnvironmentUnavailableState = useMemo<EnvironmentUnavailableState | null>(() => {
    if (!activeEnvironmentUnavailable || !activeEnvironmentUnavailableLabel || !activeEnvironment) {
      return null;
    }

    return {
      environmentId: activeEnvironment.environmentId,
      label: activeEnvironmentUnavailableLabel,
      connection: activeEnvironment.connection,
    };
  }, [activeEnvironment, activeEnvironmentUnavailable, activeEnvironmentUnavailableLabel]);
  const connectionChipShown = useConnectionChipShown(
    activeEnvironmentUnavailableState !== null,
    activeEnvironmentUnavailableState?.connection.phase === "error",
  );
  const handleReconnectActiveEnvironment = useCallback(
    async (environmentId: EnvironmentId) => {
      const result = await retryEnvironment(environmentId);
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not reconnect environment",
            description: error instanceof Error ? error.message : "Failed to reconnect.",
          }),
        );
      }
    },
    [retryEnvironment],
  );
  const projectGroupingSettings = selectProjectGroupingSettings(settings);
  const logicalProjectEnvironments = useMemo(() => {
    if (!activeProject) return [];
    const logicalKey = deriveLogicalProjectKeyFromSettings(activeProject, projectGroupingSettings);
    const memberProjects = allProjects.filter(
      (p) => deriveLogicalProjectKeyFromSettings(p, projectGroupingSettings) === logicalKey,
    );
    const seen = new Set<string>();
    const envs: Array<{
      environmentId: EnvironmentId;
      projectId: ProjectId;
      label: string;
      isPrimary: boolean;
    }> = [];
    for (const p of memberProjects) {
      if (seen.has(p.environmentId)) continue;
      seen.add(p.environmentId);
      const isPrimary = p.environmentId === primaryEnvironmentId;
      const label = environmentLabelsById.get(p.environmentId) ?? p.environmentId;
      envs.push({
        environmentId: p.environmentId,
        projectId: p.id,
        label,
        isPrimary,
      });
    }
    // Sort: primary first, then alphabetical
    envs.sort((a, b) => {
      if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
      return a.label.localeCompare(b.label);
    });
    return envs;
  }, [
    activeProject,
    allProjects,
    projectGroupingSettings,
    primaryEnvironmentId,
    environmentLabelsById,
  ]);
  const hasMultipleEnvironments = logicalProjectEnvironments.length > 1;

  const openPullRequestDialog = useCallback(
    (reference?: string) => {
      if (!canCheckoutPullRequestIntoThread) {
        return;
      }
      setPullRequestDialogState({
        initialReference: reference ?? null,
        key: Date.now(),
      });
    },
    [canCheckoutPullRequestIntoThread],
  );

  const closePullRequestDialog = useCallback(() => {
    setPullRequestDialogState(null);
  }, []);

  const openOrReuseProjectDraftThread = useCallback(
    async (input: { branch: string; worktreePath: string | null; envMode: DraftThreadEnvMode }) => {
      if (!activeProject) {
        throw new Error("No active project is available for this pull request.");
      }
      const activeProjectRef = scopeProjectRef(activeProject.environmentId, activeProject.id);
      const logicalProjectKey = deriveLogicalProjectKeyFromSettings(
        activeProject,
        projectGroupingSettings,
      );
      const storedDraftSession = getDraftSessionByLogicalProjectKey(logicalProjectKey);
      if (storedDraftSession) {
        setDraftThreadContext(storedDraftSession.draftId, input);
        setLogicalProjectDraftThreadId(
          logicalProjectKey,
          activeProjectRef,
          storedDraftSession.draftId,
          {
            threadId: storedDraftSession.threadId,
            ...input,
          },
        );
        if (routeKind !== "draft" || draftId !== storedDraftSession.draftId) {
          await navigate({
            to: "/draft/$draftId",
            params: buildDraftThreadRouteParams(storedDraftSession.draftId),
          });
        }
        return storedDraftSession.threadId;
      }

      const activeDraftSession = routeKind === "draft" && draftId ? getDraftSession(draftId) : null;
      if (
        !isServerThread &&
        activeDraftSession?.logicalProjectKey === logicalProjectKey &&
        draftId
      ) {
        setDraftThreadContext(draftId, input);
        setLogicalProjectDraftThreadId(logicalProjectKey, activeProjectRef, draftId, {
          threadId: activeDraftSession.threadId,
          createdAt: activeDraftSession.createdAt,
          runtimeMode: activeDraftSession.runtimeMode,
          interactionMode: activeDraftSession.interactionMode,
          ...input,
        });
        return activeDraftSession.threadId;
      }

      const nextDraftId = newDraftId();
      const nextThreadId = newThreadId();
      setLogicalProjectDraftThreadId(logicalProjectKey, activeProjectRef, nextDraftId, {
        threadId: nextThreadId,
        createdAt: new Date().toISOString(),
        runtimeMode: DEFAULT_RUNTIME_MODE,
        interactionMode: DEFAULT_INTERACTION_MODE,
        ...input,
      });
      await navigate({
        to: "/draft/$draftId",
        params: buildDraftThreadRouteParams(nextDraftId),
      });
      return nextThreadId;
    },
    [
      activeProject,
      draftId,
      getDraftSession,
      getDraftSessionByLogicalProjectKey,
      isServerThread,
      navigate,
      projectGroupingSettings,
      routeKind,
      setDraftThreadContext,
      setLogicalProjectDraftThreadId,
    ],
  );

  const handlePreparedPullRequestThread = useCallback(
    async (input: { branch: string; worktreePath: string | null }) => {
      await openOrReuseProjectDraftThread({
        branch: input.branch,
        worktreePath: input.worktreePath,
        envMode: input.worktreePath ? "worktree" : "local",
      });
    },
    [openOrReuseProjectDraftThread],
  );

  const selectedProviderByThreadId = composerActiveProvider ?? null;
  useLayoutEffect(() => {
    if (!isServerThread || !activeThread || !activeThreadKey) return;
    const fingerprint = authoritativeThreadSettingsFingerprint(activeThread);
    if (observedAuthoritativeThreadSettings.get(activeThreadKey) === fingerprint) return;
    observedAuthoritativeThreadSettings.set(activeThreadKey, fingerprint);
    const nextSelection = activeThread.modelSelection;
    setComposerDraftModelSelection(
      scopeThreadRef(activeThread.environmentId, activeThread.id),
      nextSelection,
      { replaceOptions: true },
    );
    setComposerDraftRuntimeMode(composerDraftTarget, activeThread.runtimeMode);
    setComposerDraftInteractionMode(composerDraftTarget, activeThread.interactionMode);
  }, [
    activeThread,
    activeThreadKey,
    composerDraftTarget,
    isServerThread,
    setComposerDraftInteractionMode,
    setComposerDraftModelSelection,
    setComposerDraftRuntimeMode,
  ]);
  const threadProvider =
    activeThread?.modelSelection.instanceId ??
    activeProject?.defaultModelSelection?.instanceId ??
    null;
  const lockedProvider = deriveLockedProvider({
    thread: activeThread,
    selectedProvider: selectedProviderByThreadId,
    threadProvider,
  });
  // Once a thread selects an environment, never substitute the primary
  // environment's config while the selected environment is still loading.
  const serverConfig = activeThread
    ? (activeEnvironment?.serverConfig ?? null)
    : (primaryEnvironment?.serverConfig ?? null);
  const versionMismatch = resolveServerConfigVersionMismatch(serverConfig);
  const versionMismatchDismissKey =
    versionMismatch && activeThread
      ? buildVersionMismatchDismissalKey(activeThread.environmentId, versionMismatch)
      : null;
  const [dismissedVersionMismatchKey, setDismissedVersionMismatchKey] = useState<string | null>(
    null,
  );
  const versionMismatchDismissed =
    versionMismatchDismissKey === dismissedVersionMismatchKey ||
    isVersionMismatchDismissed(versionMismatchDismissKey);
  const showVersionMismatchBanner =
    versionMismatch !== null && versionMismatchDismissKey !== null && !versionMismatchDismissed;
  const hasMultipleRegisteredEnvironments = environmentLabelsById.size > 1;
  const versionMismatchServerLabel =
    hasMultipleRegisteredEnvironments && activeThread
      ? `${environmentLabelsById.get(activeThread.environmentId) ?? serverConfig?.environment.label ?? activeThread.environmentId} server`
      : "server";
  const versionMismatchEnvironmentId =
    versionMismatch && activeThread ? activeThread.environmentId : null;
  const versionMismatchSelfUpdate = resolveServerSelfUpdateCapability(serverConfig);
  const systemComposerBannerItems = useMemo<ComposerBannerStackItem[]>(() => {
    const items: ComposerBannerStackItem[] = [];
    if (activeProviderAuthenticationPaused) {
      const instanceId =
        activeThread?.session?.providerInstanceId ??
        activeThread?.modelSelection.instanceId ??
        null;
      items.push({
        id: `provider-authentication-required:${instanceId ?? "unknown"}`,
        variant: "error",
        icon: <LogInIcon />,
        title: "Provider sign-in required",
        description:
          "This chat is paused because its provider login expired. It will continue automatically after sign-in.",
        actions: (
          <Button
            size="xs"
            disabled={instanceId === null}
            onClick={() => {
              if (instanceId !== null) requestProviderAccountSwitchRef.current(instanceId);
            }}
          >
            Sign in
          </Button>
        ),
      });
    }
    if (pendingPreviewDownloadApprovals.length > 0) {
      const first = pendingPreviewDownloadApprovals[0]!;
      items.push({
        id: `preview-download-approval:${first.id}`,
        variant: "warning",
        icon: <DownloadIcon />,
        title: "Browser download waiting for you",
        description: `${previewDownloadApprovalSource(first)} wants to save ${first.fileName}. The agent is paused until you choose.`,
        actionLayout: "footer-on-narrow",
        actions: <PreviewDownloadApprovalActions approval={first} size="xs" />,
      });
    }
    if (
      showVersionMismatchBanner &&
      versionMismatch &&
      versionMismatchDismissKey &&
      versionMismatchEnvironmentId
    ) {
      const hasServerUpdateAction =
        versionMismatchSelfUpdate !== "desktop-managed" &&
        resolveVersionSkewDirection(versionMismatch) !== "client-behind";
      items.push({
        id: `version-mismatch:${versionMismatchDismissKey}`,
        variant: "warning",
        icon: <TriangleAlertIcon />,
        title: "Client and server versions differ",
        description: (
          <>
            Client {versionMismatch.clientVersion} is connected to {versionMismatchServerLabel}{" "}
            {versionMismatch.serverVersion}.{" "}
            {versionSkewGuidance({
              direction: resolveVersionSkewDirection(versionMismatch),
              capability: versionMismatchSelfUpdate,
              serverLabel: versionMismatchServerLabel,
            })}
          </>
        ),
        ...(hasServerUpdateAction ? { actionLayout: "footer-on-narrow" as const } : {}),
        // The desktop-managed guidance is already the description; the action
        // slot would only repeat it. A client that is *behind* gets no server
        // action at all — updating a server that is already ahead cannot clear
        // the banner.
        actions: hasServerUpdateAction ? (
          <ServerUpdateAction
            environmentId={versionMismatchEnvironmentId}
            serverLabel={versionMismatchServerLabel}
            selfUpdate={versionMismatchSelfUpdate}
            targetVersion={versionMismatch.clientVersion}
          />
        ) : undefined,
        dismissLabel: "Dismiss version mismatch warning",
        onDismiss: () => {
          dismissVersionMismatch(versionMismatchDismissKey);
          setDismissedVersionMismatchKey(versionMismatchDismissKey);
        },
      });
    }
    return items;
  }, [
    activeProviderAuthenticationPaused,
    activeThread?.modelSelection.instanceId,
    activeThread?.session?.providerInstanceId,
    setDismissedVersionMismatchKey,
    showVersionMismatchBanner,
    versionMismatch,
    versionMismatchDismissKey,
    versionMismatchEnvironmentId,
    versionMismatchSelfUpdate,
    versionMismatchServerLabel,
    pendingPreviewDownloadApprovals,
  ]);
  const providerStatuses = serverConfig?.providers ?? EMPTY_PROVIDERS;
  const activeSessionProviderDriver = deriveActiveSessionProviderDriver({
    thread: activeThread,
    providers: providerStatuses,
  });

  return {
    environmentId,
    threadId,
    routeKind,
    onDiffPanelOpen,
    reserveTitleBarControlInset,
    forceExpandedMobileComposer,
    embeddedSideChat,
    embeddedPanelMaximized,
    hideWorkspaceHeader,
    projectScriptsPortalTarget,
    chatColumnHeader,
    agentSurfaces,
    chatTransitionPhase,
    chatTransitionExpired,
    onChatTransitionSettle,
    requestedArtifactId,
    agentId,
    chatViewRootRef,
    draftId,
    handleNewThread,
    routeThreadRef,
    routeServerThreadRef,
    routeServerThreadShell,
    routeServerThreadDetail,
    routeServerThreadStatus,
    routeEnvironmentThreadState,
    inferredThreadSyncPhase,
    threadSyncPhase,
    threadDetailLoading,
    threadCatchingUp,
    routeThreadKey,
    routeEnvironment,
    environmentLabelsById,
    threadEnvironmentUnreachable,
    primaryEnvironment,
    refreshServerProviders,
    consumeProviderUsageReset,
    startHostRepair,
    newClaudeAccountLoginRef,
    requestProviderAccountSwitchRef,
    providerUsageRefreshRpcRef,
    providerUsageRefreshCoordinatorRef,
    openTerminal,
    writeTerminal,
    closeTerminalMutation,
    refreshThreadPlanCommand,
    createThread,
    deleteThread,
    updateThreadMetadata,
    removeQueuedMessage,
    sendQueuedMessageNow,
    startThreadTurn,
    forkThreadAction,
    promoteSideChatAction,
    archiveThreadAction,
    interruptThreadTurn,
    promoteQueuedThreadTurns,
    queuedMessagePromotionPhasesRef,
    queuedMessagePromotionPhases,
    setQueuedMessagePromotionPhases,
    stopThreadSession,
    stopThreadTask,
    revertThreadCheckpoint,
    openPreview,
    closePreview,
    reportPreviewActivity,
    retryEnvironment,
    composerDraftTarget,
    transcriptionOwnerKey,
    draftThread,
    recentServerThread,
    serverThread,
    hasOlderThreadHistory,
    olderHistoryMessageCount,
    olderHistoryLoading,
    loadOlderThreadHistory,
    loadingServerThread,
    activeServerThread,
    showProviderUsageBar,
    chatOverviewPanelCollapsed,
    setChatOverviewPanelCollapsed,
    chatMainPaneEl,
    setChatMainPaneEl,
    overviewPanelWidth,
    setOverviewPanelWidth,
    recordProviderUsage,
    settings,
    primaryServerSettings,
    setStickyComposerModelSelection,
    timestampFormat,
    autoOpenPlanSidebar,
    navigate,
    resolvedTheme,
    diffThemeName,
    composerRuntimeMode,
    composerInteractionMode,
    composerActiveProvider,
    composerDraftModelState,
    setComposerDraftPrompt,
    addComposerDraftImages,
    setComposerDraftModelSelection,
    setComposerDraftRuntimeMode,
    setComposerDraftInteractionMode,
    clearComposerDraftContent,
    setDraftThreadContext,
    getDraftSessionByLogicalProjectKey,
    getDraftSession,
    setLogicalProjectDraftThreadId,
    promptRef,
    composerImagesRef,
    composerTerminalContextsRef,
    composerElementContextsRef,
    localComposerRef,
    sharedComposerRef,
    composerRef,
    isFileDragOverTimeline,
    setIsFileDragOverTimeline,
    showScrollToBottom,
    setShowScrollToBottom,
    chatAuxDialogsRef,
    expandedImageDraftTarget,
    currentImageDraftTarget,
    optimisticUserMessages,
    setOptimisticUserMessages,
    optimisticUserMessagesRef,
    localDraftErrorsByDraftId,
    setLocalDraftErrorsByDraftId,
    localServerErrorsByThreadKey,
    setLocalServerErrorsByThreadKey,
    dismissedServerErrorsByThreadKey,
    setDismissedServerErrorsByThreadKey,
    isConnecting,
    isRevertingCheckpoint,
    setIsRevertingCheckpoint,
    hostRepairStartingErrorKey,
    setHostRepairStartingErrorKey,
    hostRepairStartedErrorKey,
    setHostRepairStartedErrorKey,
    resolvePushToTalkTerminalTargetRef,
    writePushToTalkTranscriptRef,
    setThreadErrorRef,
    shouldUsePlanSidebarSheet,
    hasCoarsePointer,
    isPhonePortraitViewport,
    usesOnScreenKeyboard,
    appVoiceCaptureEnabled,
    planSidebarDismissedForTurnRef,
    planSidebarOpenOnNextThreadRef,
    terminalFocusRequestId,
    setTerminalFocusRequestId,
    pullRequestDialogState,
    setPullRequestDialogState,
    terminalUiLaunchContext,
    setTerminalUiLaunchContext,
    attachmentPreviewHandoffByMessageId,
    setAttachmentPreviewHandoffByMessageId,
    pendingServerThreadEnvMode,
    setPendingServerThreadEnvMode,
    pendingServerThreadBranch,
    setPendingServerThreadBranch,
    lastInvokedScriptByProjectId,
    setLastInvokedScriptByProjectId,
    legendListRef,
    composerOverlayElement,
    setComposerOverlayElement,
    composerOverlayHeight,
    setComposerOverlayHeight,
    phoneComposerFocused,
    setPhoneComposerFocused,
    phoneVisualViewportBottomInset,
    setPhoneVisualViewportBottomInset,
    floatingFooterBottomInset,
    isAtEndRef,
    attachmentPreviewHandoffByMessageIdRef,
    attachmentPreviewPromotionInFlightByMessageIdRef,
    sendInFlightRef,
    composerSendScopeRef,
    deferredSendOriginRef,
    draftThreadPersistedRef,
    persistDraftThreadPromiseRef,
    activeThreadIdRef,
    terminalUiOpenByThreadRef,
    terminalUiState,
    storeSetMainSurface,
    storeSetTerminalFullscreen,
    terminalMainSurfaceActive,
    phoneTerminalLayout,
    terminalFullscreen,
    storeSplitTerminal,
    storeSplitTerminalVertical,
    storeNewTerminal,
    storeSetActiveTerminal,
    storeCloseTerminal,
    storeRejectPendingTerminalOpen,
    fallbackDraftProjectRef,
    fallbackDraftProject,
    localDraftError,
    localServerErrorEntry,
    localDraftThread,
    isServerThread,
    activeThread,
    activeThreadKey,
    activeThreadKeyRef,
    chatViewMountedRef,
    activeQueuedMessagePromotionState,
    queuedMessagePromotionInFlight,
    activeEnvironment,
    activeThreadEnvironmentProviders,
    activeThreadProviderAuthStatus,
    activeProviderAuthenticationPaused,
    threadError,
    hostRepairFailure,
    hostRepairErrorKey,
    runtimeMode,
    interactionMode,
    appliedInteractionMode,
    isLocalDraftThread,
    canCheckoutPullRequestIntoThread,
    activeThreadId,
    runningTerminalIds,
    activeThreadKnownSessionsRaw,
    activeThreadKnownSessions,
    activeServerOrderedTerminalIds,
    activeKnownTerminalIds,
    activeTerminalLabelsById,
    activeTerminalActivity,
    activeThreadRef,
    runPushToTalkTerminalWrite,
    persistComposerModelDefaults,
    startupResumePendingByThreadKey,
    closingSideChatThreadIds,
    setClosingSideChatThreadIds,
    promotingSideChatThreadId,
    setPromotingSideChatThreadId,
    activeEnvironmentShell,
    sideChatShellSnapshot,
    sideChatShellThreads,
    sideChatChildShells,
    allSideChatChildren,
    sideChatChildren,
    activeSideChatActivity,
    waitingOnYouAttachment,
    activeRightPanelKind,
    rightPanelSurfaces,
    rightPanelWidth,
    activeRightPanelSurface,
    secondaryRightPanelSurface,
    visibleSecondaryRightPanelSurface,
    diffOpen,
    rightPanelSplitDirection,
    rightPanelSplitRatio,
    visibleRightPanelPreviewSurface,
    visibleRightPanelTerminalSurface,
    activePreviewState,
    previewOwnerThreadRef,
    ownerPreviewState,
    serverTakenOverPreviewTabs,
    serverTakenOverPreviewKey,
    optimisticallyHandedBackTabIds,
    setOptimisticallyHandedBackTabIds,
    isHandingBackPreviewTabs,
    setIsHandingBackPreviewTabs,
    visibleTakenOverPreviewTabs,
    handBackTakenOverPreviewTabs,
    focusTakenOverPreviewTab,
    pendingPreviewDownloadApprovals,
    reportedPreviewControlKey,
    previewControllerByTabId,
    activePreviewMiniPlayer,
    floatingPreviewTabIds,
    panelTerminalIds,
    previewPanelOpen,
    rightPanelOpen,
    sheetEntryTransition,
    setSheetEntryTransition,
    suppressSheetOpen,
    visibleRightPanelOpen,
    canMaximizeRightPanel,
    rightPanelMaximized,
    inlineRightPanelOwnsTitleBar,
    showWorkspaceHeader,
    focusedRightPanelThreadKeyRef,
    sideChatAvailable,
    liveSideChatShellSequence,
    simulatorSessionsSeenRef,
    planSidebarOpen,
    activeLatestTurn,
    activeSourceProposedPlan,
    activeThreadEnvironmentId,
    activeThreadIdForPlans,
    sourcePlanThreadRef,
    sourceThreadProposedPlans,
    threadPlanCatalog,
    latestTurnSettled,
    activeProjectRef,
    activeProject,
    visibleProjectScripts,
    openTerminalWithRollback,
    handleNewThreadInActiveProject,
    persistLocalDraftThread,
    persistLocalDraftThreadRef,
    handleMainSurfaceChange,
    deferredCommands,
    pendingSends,
    recoveredSendMessages,
    outboxMessages,
    updateOutboxMessage,
    removedOutboxIds,
    setRemovedOutboxIds,
    outboxChipPhase,
    retryOutboxMessage,
    activeEnvironmentBootstrapComplete,
    activeProjectKey,
    pendingFileSurfaceIdsByProject,
    setPendingFileSurfaceIdsByProject,
    pendingCodePathsByThreadKey,
    setPendingCodePathsByThreadKey,
    pendingCodePathsByThreadKeyRef,
    codeSurfaceSaveControlRef,
    pendingFileSurfaceIds,
    clearCodePendingForThread,
    handleCodePendingChange,
    handleFilePendingChange,
    configuredPreviewUrls,
    allProjects,
    primaryEnvironmentId,
    activeEnvironmentConnectionPhase,
    composerEnvironment,
    canReferenceLocalFiles,
    activeEnvironmentUnavailable,
    canQueueLocalMessage,
    showThreadSyncOverlay,
    scrollToEndChipVisible,
    activeEnvironmentUnavailableLabel,
    activeEnvironmentUnavailableState,
    connectionChipShown,
    handleReconnectActiveEnvironment,
    projectGroupingSettings,
    logicalProjectEnvironments,
    hasMultipleEnvironments,
    openPullRequestDialog,
    closePullRequestDialog,
    openOrReuseProjectDraftThread,
    handlePreparedPullRequestThread,
    selectedProviderByThreadId,
    threadProvider,
    lockedProvider,
    serverConfig,
    versionMismatch,
    versionMismatchDismissKey,
    dismissedVersionMismatchKey,
    setDismissedVersionMismatchKey,
    versionMismatchDismissed,
    showVersionMismatchBanner,
    hasMultipleRegisteredEnvironments,
    versionMismatchServerLabel,
    versionMismatchEnvironmentId,
    versionMismatchSelfUpdate,
    systemComposerBannerItems,
    providerStatuses,
    activeSessionProviderDriver,
    pendingServerThreadStartFromOriginByThreadId,
    setPendingServerThreadStartFromOriginByThreadId,
  };
}

export type ChatViewThreadState = ReturnType<typeof useChatViewThreadState>;
