import type { RequestProviderAccountAction } from "../chat/providerAccountActions";
import {
  ProviderInstanceId,
  type ScopedThreadRef,
  type ThreadId,
  type OrchestrationMessageInputOrigin,
} from "@t3tools/contracts";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { scriptsForThread } from "@t3tools/shared/projectScripts";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { type LegendListRef } from "@legendapp/list/react";

import { useComposerHandleContext } from "../../composerHandleContext";
import {
  type ComposerImageAttachment,
  type DraftThreadEnvMode,
  useComposerDraftModelState,
  useComposerDraftStore,
  type DraftId,
} from "../../composerDraftStore";
import { environmentCatalog } from "../../connection/catalog";
import { isElectron } from "../../env";
import { useConnectionLossShown } from "../../hooks/useConnectionLossShown";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useOnScreenKeyboard } from "../../hooks/useOnScreenKeyboard";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useTheme } from "../../hooks/useTheme";
import { useThreadActions } from "../../hooks/useThreadActions";
import { retainBackgroundScope } from "../../lib/backgroundActivityReporter";
import { type ElementContextDraft } from "../../lib/elementContext";
import { type TerminalContextDraft } from "../../lib/terminalContext";
import { NO_PROVIDER_MODEL_SELECTION } from "../../providerInstances";
import { useProviderUsageStore } from "../../providerUsageStore";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../../rightPanelLayout";
import { isLatestTurnSettled } from "../../session-logic";
import {
  useProject,
  useThread,
  useThreadDetail,
  useThreadProposedPlans,
  useThreadShell,
  useThreadStatus,
} from "../../state/entities";
import {
  useEnvironment,
  useEnvironmentLabelsById,
  usePrimaryEnvironment,
} from "../../state/environments";
import { previewEnvironment } from "../../state/preview";
import { primaryServerSettingsAtom, serverEnvironment } from "../../state/server";
import { terminalEnvironment } from "../../state/terminal";
import { threadEnvironment, useEnvironmentThread } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { resolveThreadSyncPhase, threadSyncBlocksSend } from "../../threadSync";
import { DEFAULT_INTERACTION_MODE, DEFAULT_RUNTIME_MODE, type ChatMessage } from "../../types";
import { useUiStateStore } from "../../uiStateStore";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useWaitingOnYouAttachment } from "../agents/waitingOnYouAttachment";
import { shouldOfferAppVoiceCapture } from "../chat/appVoiceCaptureAvailability";
import { type ChatAuxDialogsHandle } from "../chat/ChatAuxDialogs";
import { type ChatComposerHandle } from "../chat/ChatComposer";
import { THIN_PORTRAIT_MOBILE_MEDIA_QUERY } from "../chat/mobileImageViewer";
import {
  isProviderAuthenticationPauseActive,
  resolveThreadProviderAuthStatus,
} from "../chat/providerAuthPause";
import { isHostRepairEligibleThreadError } from "../chat/ThreadErrorBanner";
import type { PendingClaudeAccountLogin } from "../chat/useChatProviderAccountSwitch";
import { type PushToTalkTerminalTarget } from "../chat/useChatPushToTalk";
import { useChatThreadHistory } from "../chat/useChatThreadHistory";
import {
  buildLoadingThreadFromShell,
  buildLocalDraftThread,
  LAST_INVOKED_SCRIPT_BY_PROJECT_KEY,
  LastInvokedScriptByProjectSchema,
  type PullRequestDialogState,
  type QueuedMessagePromotionPhases,
  resolveVisibleServerThreadError,
  shouldPersistComposerModelDefaults,
} from "../ChatView.logic";
import { createProviderUsageRefreshCoordinator } from "../settings/providerUsageRefresh";
import {
  EMPTY_PROVIDERS,
  type ChatViewContentProps,
  type LocalThreadErrorEntry,
  type TerminalLaunchContext,
  type ThreadPlanCatalogEntry,
} from "./chatViewTypes";
import {
  recordWebPageLifecycleEvent,
  recordWebPageThreadReady,
} from "../../browser/webPageLifecycle";
import { useChatViewEnvironmentAndBannerState } from "./useChatViewEnvironmentAndBannerState";
import { useChatViewMobileViewport } from "./useChatViewMobileViewport";
import { useChatViewRightPanelAndPreviewState } from "./useChatViewRightPanelAndPreviewState";
import { useChatViewTerminalSurfaceState } from "./useChatViewTerminalSurfaceState";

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
  // iPhone crash checkpoints: which chat opened, and how much it held once
  // loaded. A WebKit memory kill leaves only the last checkpoint behind.
  const recordsPageLoad = routeKind === "server" && !embeddedSideChat;
  useEffect(() => {
    if (recordsPageLoad) recordWebPageLifecycleEvent("thread-open");
  }, [environmentId, recordsPageLoad, threadId]);
  const recordedReadyKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!recordsPageLoad || threadSyncPhase !== null || routeServerThreadDetail === null) return;
    const key = `${environmentId}:${threadId}`;
    if (recordedReadyKeyRef.current === key) return;
    recordedReadyKeyRef.current = key;
    recordWebPageThreadReady({
      messages: routeServerThreadDetail.messages.length,
      activities: routeServerThreadDetail.activities.length,
    });
  }, [environmentId, recordsPageLoad, routeServerThreadDetail, threadId, threadSyncPhase]);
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
  const newClaudeAccountLoginRef = useRef<PendingClaudeAccountLogin | null>(null);
  const requestProviderAccountSwitchRef = useRef<RequestProviderAccountAction>(() => undefined);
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
    setThreadPinned: setThreadPinnedAction,
    promoteSideChat: promoteSideChatAction,
    archiveThread: archiveThreadAction,
    unarchiveThread: unarchiveThreadAction,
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
  const mobileViewport = useChatViewMobileViewport({ isPhonePortraitViewport });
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
  const pausedProviderInstanceId =
    activeThread?.session?.providerInstanceId ?? activeThread?.modelSelection.instanceId ?? null;
  const activeProviderAuthenticationPaused = isProviderAuthenticationPauseActive({
    sessionStatus: activeThread?.session?.status,
    sessionLastError: activeThread?.session?.lastError,
    providerAuthStatus: activeThreadProviderAuthStatus,
    stagedProviderAuthStatus:
      composerActiveProvider !== null && composerActiveProvider !== pausedProviderInstanceId
        ? resolveThreadProviderAuthStatus({
            instanceId: composerActiveProvider,
            providers: activeThreadEnvironmentProviders,
          })
        : null,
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
  const activeThreadRef = useMemo(
    () => (activeThread ? scopeThreadRef(activeThread.environmentId, activeThread.id) : null),
    [activeThread],
  );
  const persistComposerModelDefaults = shouldPersistComposerModelDefaults({
    embeddedSideChat,
    threadIsSideChat: activeThread?.isSideChat === true,
  });
  /**
   * A waiting-on-you request the user tagged onto this message. Sending the
   * message is what closes it out, so it is read here rather than in the card.
   */
  const waitingOnYouAttachment = useWaitingOnYouAttachment(activeThreadKey);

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

  const terminalSurfaceState = useChatViewTerminalSurfaceState({
    environmentId,
    threadId,
    routeThreadRef,
    agentSurfaces,
    isServerThread,
    isLocalDraftThread,
    activeThread,
    activeThreadId,
    activeThreadRef,
    activeThreadIdRef,
    activeProject,
    activeProjectRef,
    runtimeMode,
    interactionMode,
    composerRef,
    draftThreadPersistedRef,
    persistDraftThreadPromiseRef,
    resolvePushToTalkTerminalTargetRef,
    writePushToTalkTranscriptRef,
    setTerminalFocusRequestId,
    handleNewThread,
    openTerminal,
    createThread,
  });

  const rightPanelAndPreviewState = useChatViewRightPanelAndPreviewState({
    environmentId,
    embeddedSideChat,
    hideWorkspaceHeader,
    shouldUsePlanSidebarSheet,
    terminalMainSurfaceActive: terminalSurfaceState.terminalMainSurfaceActive,
    isServerThread,
    activeThread,
    activeThreadRef,
    activeThreadKey,
    reportPreviewActivity,
  });

  const environmentAndBannerState = useChatViewEnvironmentAndBannerState({
    environmentId,
    threadId,
    routeKind,
    draftId,
    chatTransitionPhase,
    threadDetailLoading,
    showScrollToBottom,
    isServerThread,
    activeThread,
    activeThreadRef,
    activeThreadKey,
    activeProject,
    visibleProjectScripts,
    routeEnvironment,
    activeEnvironment,
    primaryEnvironment,
    environmentLabelsById,
    activeEnvironmentBootstrapComplete:
      rightPanelAndPreviewState.activeEnvironmentBootstrapComplete,
    activeProviderAuthenticationPaused,
    pendingPreviewDownloadApprovals: rightPanelAndPreviewState.pendingPreviewDownloadApprovals,
    canCheckoutPullRequestIntoThread,
    setPullRequestDialogState,
    settings,
    composerDraftTarget,
    composerActiveProvider,
    setComposerDraftModelSelection,
    setComposerDraftRuntimeMode,
    setComposerDraftInteractionMode,
    setDraftThreadContext,
    getDraftSessionByLogicalProjectKey,
    getDraftSession,
    setLogicalProjectDraftThreadId,
    requestProviderAccountSwitchRef,
    retryEnvironment,
    navigate,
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
    setThreadPinnedAction,
    promoteSideChatAction,
    archiveThreadAction,
    unarchiveThreadAction,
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
    ...mobileViewport,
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
    activeThreadRef,
    persistComposerModelDefaults,
    waitingOnYouAttachment,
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
    ...terminalSurfaceState,
    ...rightPanelAndPreviewState,
    ...environmentAndBannerState,
    pendingServerThreadStartFromOriginByThreadId,
    setPendingServerThreadStartFromOriginByThreadId,
  };
}

export type ChatViewThreadState = ReturnType<typeof useChatViewThreadState>;
