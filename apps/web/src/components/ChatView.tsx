import { isAgentsProjectId } from "@t3tools/shared/vmAgents";
import { defaultInstanceIdForDriver } from "@t3tools/shared/providerDriver";
import { beginComposerImageDrag, endComposerImageDrag } from "~/lib/composerImageDrop";
import { IMAGE_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/userMessagePresentation";
import { ChatNotificationHighlight } from "./chat/ChatNotificationHighlight";
import { markStartupChatMounted } from "~/startupSplash";
import {
  acknowledgeableSendCommandIds,
  composerDraftMatchesSend,
  pendingSendMessages,
} from "./chat/pendingSends";
import { isBuiltInProject } from "@t3tools/client-runtime/state/project-statistics";
import { flattenComposerReferenceLinks } from "@t3tools/shared/composerReferences";
import { appendImageFeedback } from "@t3tools/client-runtime/state/image-markup";
import type { ImageMarkupAction } from "./chat/ChatImageMarkup";
import { collectThreadFileReferencesByTurnId } from "@t3tools/client-runtime/state/turn-file-references";
import {
  canResumeFailedThreadSession,
  describeRunningBackgroundTasks,
} from "@t3tools/client-runtime/state/thread-activity";
import {
  OfflineOutboxChip,
  type OfflineOutboxMessage,
  useOfflineOutboxChipPhase,
} from "./chat/OfflineOutbox";
import { QueuedMessagesChip } from "./chat/QueuedMessagesChip";
import {
  COMPOSER_STATUS_COUNT_CHIP_CLASS_NAME,
  COMPOSER_WORKING_CHIP_CLASS_NAME,
} from "./chat/composerStatusIconChip";
import {
  backgroundHeldMessageId,
  backgroundSendInterruption,
  isBackgroundHeldMessageId,
  isHeldMessageId,
  removedHeldMessageIds,
} from "@t3tools/shared/heldMessages";
import { isProjectStorageCleanupMessageId } from "@t3tools/shared/automaticMessages";
import { formatEditedMessagePrompt, makeEditedMessageId } from "@t3tools/shared/messageEdit";
import { truncateReplyQuote, useComposerQuoteStore } from "../composerQuote";
import { isSideChatSessionPreparing } from "@t3tools/client-runtime/state/thread-activity";
import {
  CommandId,
  DEFAULT_MODEL,
  type DiscoveredLocalServer,
  type EnvironmentId,
  type PreviewSessionSnapshot,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  MessageId,
  type ModelSelection,
  type ProjectId,
  ProviderInstanceId,
  type ServerProvider,
  type ScopedThreadRef,
  type ThreadArtifactSummary,
  ThreadId,
  type TurnId,
  OrchestrationThreadActivity,
  type OrchestrationMessageInputOrigin,
  ProviderInteractionMode,
  ProviderDriverKind,
  RuntimeTaskId,
  RuntimeMode,
  TerminalOpenInput,
} from "@t3tools/contracts";
import {
  connectionStatusTitle,
  type EnvironmentConnectionPresentation,
} from "@t3tools/client-runtime/connection";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { createModelSelection } from "@t3tools/shared/model";
import {
  scriptsForThread,
  projectScriptCwd,
  projectScriptRuntimeEnv,
} from "@t3tools/shared/projectScripts";
import { truncate } from "@t3tools/shared/String";
import { RESUME_PROMPT } from "@t3tools/shared/resumePrompt";
import { buildSettingsUpdatePrompt, isSettingsUpdatePrompt } from "@t3tools/shared/settingsPrompt";
import { nextTerminalId, resolveTerminalSessionLabel } from "@t3tools/shared/terminalLabels";
import { Debouncer } from "@tanstack/react-pacer";
import { useAtomValue } from "@effect/atom-react";
import {
  type DragEvent as ReactDragEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal, flushSync } from "react-dom";
import { useNavigate } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { isElectron } from "../env";
import { readLocalApi } from "../localApi";
import { useDiffPanelStore } from "../diffPanelStore";
import {
  canReferenceLocalComposerFiles,
  parseStandaloneComposerSlashCommand,
} from "../composer-logic";
import { projectActionRequestMessage, parseActionSlashCommand } from "../projectActionRequest";
import {
  parseSideChatSlashCommand,
  sideChatRequestMessage,
} from "@t3tools/shared/sollaFeatureMentions";
import { noSlopRequestMessage, parseNoSlopSlashCommand } from "@t3tools/shared/noSlop";
import { takePendingTranscriptionToast } from "../voiceTranscriptionHandoff";
import { dismissVoiceTranscriptionResult } from "../backgroundTasks";
import {
  derivePhase,
  deriveTimelineEntries,
  deriveActiveWorkStartedAt,
  deriveTaskListState,
  findPanelProposedPlan,
  findWaitingProposedPlan,
  deriveWorkLogEntries,
  isLatestTurnSettled,
} from "../session-logic";
import { type LegendListRef } from "@legendapp/list/react";
import { proposedPlanStatus } from "@t3tools/shared/proposedPlans";
import {
  rememberTimelineThreadScroll,
  resolveTimelineScrollSnapshotFollowEnd,
  resolveTimelineSendScrollPlan,
  shouldResumeTimelineLiveFollow,
  type TimelineThreadScrollMemory,
  type TimelineScrollMode,
} from "./chat/timelineScrollAnchoring";
import { useTimelineInitialScroll } from "./chat/useTimelineInitialScroll";
import { withTimelineScrollWriter } from "./chat/timelineScrollDiagnostics";
import { TimelineScrollToEndButton } from "./chat/TimelineScrollToEndButton";
import { isAutoResumePendingWork, shouldAnnounceAgentAutoResume } from "../agentMode";
import { isGitInitRequestReady, useGitInitRequestStore } from "../gitInitRequest";
import { describeSendOverRunningTasks, isProviderTaskActive } from "../providerTasks";
import {
  deriveDeliveredMessageIds,
  derivePromotedQueuedMessageIds,
  deriveSteeredQueuedMessageIds,
  deriveUnsentMessage,
  expandDeliveredMessageIds,
} from "../messageDelivery";
import { ProviderTasksChip } from "./ProviderTasksChip";
import { useUiStateStore } from "../uiStateStore";
import {
  DEFAULT_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  MAX_TERMINALS_PER_GROUP,
  type ChatMessage,
  type Thread,
  type ThreadShell,
  type TurnDiffSummary,
} from "../types";
import { useTheme } from "../hooks/useTheme";
import { useTurnDiffSummaries } from "../hooks/useTurnDiffSummaries";
import { isCommandPaletteOpen } from "../commandPaletteBus";
import { buildTemporaryWorktreeBranchName } from "@t3tools/shared/git";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { useOnScreenKeyboard } from "../hooks/useOnScreenKeyboard";
import { shouldOfferAppVoiceCapture } from "./chat/appVoiceCaptureAvailability";
import {
  composerViewportBottomInset,
  pendingComposerMaxHeight,
  resolveChatFooterLayout,
  resolvePhoneComposerFocus,
  resolvePhoneKeyboardInset,
  resolveVisualViewportTopInRectSpace,
  shouldDockPhoneDraftComposer,
  sumPaneTopChromeHeights,
} from "./chat/mobileComposerViewport";
import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../rightPanelLayout";
import {
  clampRightPanelSplitRatio,
  resolveRightPanelThreadFocus,
  selectActiveRightPanel,
  THREAD_TERMINAL_SURFACE_ID,
  selectActiveRightPanelSurface,
  selectSecondaryRightPanelSurface,
  selectThreadRightPanelState,
  type RightPanelSurface,
  useRightPanelStore,
} from "../rightPanelStore";
import { useRightPanelOwnerRef } from "../rightPanelOwner";
import {
  isPreviewSupportedInRuntime,
  setActivePreviewTab,
  useThreadPreviewState,
  type DesktopPreviewOverlay,
} from "../previewStateStore";
import { shouldHoldComposerSend } from "./chat/composerSendQueue";
import { heldMessageQueue } from "./chat/heldMessageQueue";
import { queuedSendNowStore } from "./chat/queuedSendNowState";
import { addBrowserSurface } from "./preview/addBrowserSurface";
import { closePreviewSession } from "./preview/closePreviewSession";
import { openDiscoveredPort } from "./preview/openDiscoveredPort";
import { describeRightPanelCloseConfirmation } from "./rightPanelCloseConfirmation";
import { confirmInApp } from "./ui/appConfirm";
import { previewControllerFromAgentControl } from "./preview/previewTabAgentIndicator";
import { ThreadPreviewMiniPlayer } from "./preview/ThreadPreviewMiniPlayer";
import { PreviewDownloadDirectorySync } from "./preview/PreviewDownloadDirectorySync";
import { subscribePreviewAction } from "./preview/previewActionBus";
import { getConfiguredPreviewUrls } from "./preview/previewEmptyStateLogic";
import { PreviewSessionHydrator } from "./preview/PreviewSessionHydrator";
import {
  PreviewDownloadApprovalActions,
  previewDownloadApprovalSource,
} from "./preview/PreviewDownloadApprovalPrompt";
import { reconcileHydratedBrowserSurfaces } from "./preview/reconcileHydratedBrowserSurfaces";
import {
  resolveNewSimulatorSessions,
  type SimulatorSessionsSeen,
} from "./simulator/simulatorAutoFocus";
import {
  selectThreadPreviewMiniPlayer,
  usePreviewMiniPlayerStore,
} from "../previewMiniPlayerStore";
import {
  resolveRightPanelSurfaceTitle,
  RightPanelTabs,
  type SideChatTabStatus,
} from "./RightPanelTabs";
import { RightPanelSplitLayout } from "./RightPanelSplitLayout";
import { ThreadArtifactDeepLinkOpener, ThreadArtifactMenu } from "./artifacts/ThreadArtifactShelf";
import { VoiceNoteRecordingOverlay } from "./chat/VoiceNoteRecordingOverlay";
import { ClaudeAccountsPanel } from "./chat/ProviderAccountSwitcher";
import { DiffWorkerPoolProvider } from "./DiffWorkerPoolProvider";
import { BranchToolbar } from "./BranchToolbar";
import { resolveShortcutCommand, shortcutLabelForCommand } from "../keybindings";
import {
  DownloadIcon,
  LoaderCircleIcon,
  LogInIcon,
  MessageSquareIcon,
  PencilIcon,
  RotateCcwIcon,
  SendHorizontalIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { cn, randomHex, randomUUID } from "~/lib/utils";

import {
  COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
  COLLAPSED_SIDEBAR_TITLEBAR_INSET_MD_CLASS,
} from "~/workspaceTitlebar";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { prependWaitingOnYouReply } from "@t3tools/shared/agentAttentionFollowUp";
import { resolveBlockedSend, resolveSendDisabledReason } from "./ChatView.logic";
import { takenOverPreviewTabs } from "@t3tools/client-runtime/preview/tab-control";
import { ShipItCtaBar } from "./chat/ShipItCtaBar";
import { PreviewHandBackBar } from "./chat/PreviewHandBackBar";
import { ShipItRocketOverlay } from "./chat/ShipItRocketOverlay";
import { ChatAuxDialogs, type ChatAuxDialogsHandle } from "./chat/ChatAuxDialogs";
import { ChatRightPanelSurfaceContent } from "./chat/ChatRightPanelSurfaceContent";
import { useChatParkedAndBranchBanners } from "./chat/useChatParkedAndBranchBanners";
import {
  useChatPausedThreadCard,
  useChatUsageLockedBulkResume,
} from "./chat/useChatPausedThreadRecovery";
import { useChatPendingRequests } from "./chat/useChatPendingRequests";
import { useChatPlanActions } from "./chat/useChatPlanActions";
import { useChatProjectScripts } from "./chat/useChatProjectScripts";
import { useChatProviderAccountSwitch } from "./chat/useChatProviderAccountSwitch";
import { useChatPushToTalk, type PushToTalkTerminalTarget } from "./chat/useChatPushToTalk";
import { useChatShipIt } from "./chat/useChatShipIt";
import { useChatThreadHistory } from "./chat/useChatThreadHistory";
import { WaitingOnYouComposerTag } from "./agents/WaitingOnYouComposerTag";
import {
  detachWaitingOnYou,
  getWaitingOnYouAttachment,
  useWaitingOnYouAttachment,
} from "./agents/waitingOnYouAttachment";
import { ProjectScriptsControlForProject } from "./ProjectScriptsControl";
import { projectScriptIdFromCommand } from "~/projectScripts";
import { newCommandId, newDraftId, newMessageId, newThreadId } from "~/lib/utils";
import { formatProviderDriverKindLabel, resolveSelectableProvider } from "../providerModels";
import { nextClaudeAccountInstance, NO_PROVIDER_MODEL_SELECTION } from "../providerInstances";
import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../hooks/useSettings";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import {
  resolveAppModelSelectionForInstance,
  selectAppModelWithHighEffort,
} from "../modelSelection";
import { getTerminalFocusOwner } from "../lib/terminalFocus";
import { isPreviewFocused } from "../lib/previewFocus";
import { resolveNewDraftStartFromOrigin } from "../lib/chatThreadActions";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "../logicalProject";
import {
  buildDraftThreadRouteParams,
  buildThreadRouteParams,
  resolveArtifactRouteNavigation,
} from "../threadRoutes";
import {
  type ComposerImageAttachment,
  type DraftThreadEnvMode,
  markPromotedDraftThreadByRef,
  useComposerDraftModelState,
  useComposerDraftStore,
  type DraftId,
} from "../composerDraftStore";
import {
  appendTerminalContextsToPrompt,
  formatTerminalContextLabel,
  stripInlineTerminalContextPlaceholders,
  type TerminalContextDraft,
  type TerminalContextSelection,
} from "../lib/terminalContext";
import {
  appendElementContextsToPrompt,
  type ElementContextDraft,
  formatElementContextLabel,
} from "../lib/elementContext";
import { appendPreviewAnnotationPrompt } from "../lib/previewAnnotation";
import { appendReviewCommentsToPrompt, type ReviewCommentContext } from "../reviewCommentContext";
import { appendInterruptedTasksNotice } from "../lib/interruptedTasksNotice";
import { environmentCatalog } from "../connection/catalog";
import {
  PHONE_TERMINAL_LAYOUT_MEDIA_QUERY,
  resolveTerminalModeFullscreen,
} from "../terminalModeLayout";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { useKnownTerminalSessions, useThreadRunningTerminalIds } from "../state/terminalSessions";
import { useEnvironmentQuery } from "../state/query";
import {
  primaryServerAvailableEditorsAtom,
  primaryServerKeybindingsAtom,
  primaryServerSettingsAtom,
  serverEnvironment,
} from "../state/server";
import { terminalEnvironment } from "../state/terminal";
import { threadEnvironment, useEnvironmentThread } from "../state/threads";
import { vcsEnvironment } from "../state/vcs";
import {
  useEnvironment,
  useEnvironmentLabelsById,
  usePrimaryEnvironment,
} from "../state/environments";
import {
  useProject,
  useProjects,
  useThread,
  useThreadDetail,
  useThreadProposedPlans,
  useThreadShell,
  useThreadStatus,
  readEnvironmentSupportsSideChats,
} from "../state/entities";
import { environmentShell } from "../state/shell";
import { scopeThreadShell } from "@t3tools/client-runtime/state/models";
import { ChatComposer, type ChatComposerHandle } from "./chat/ChatComposer";
import { ComposerAgentCall } from "./agentCall/ComposerAgentCall";
import { retainBackgroundScope } from "../lib/backgroundActivityReporter";
import { ComposerStatusRail } from "./chat/ComposerStatusRail";
import { ComposerConnectionChip, useConnectionChipShown } from "./chat/ComposerConnectionChip";
import { useConnectionLossShown } from "../hooks/useConnectionLossShown";
import { useThreadActions } from "../hooks/useThreadActions";
import {
  deriveWorkingSideChatsByParent,
  isSideChatActivelyWorking,
  SIDE_CHAT_PROMOTION_CONFIRMATION,
  sideChatDisplayTitle,
  sideChatParentActivityKey,
} from "../sideChat";
import { useStartupResumeStore } from "../startupResumeStore";
import { useStartupAutoResumeStalled } from "./chat/useChatViewTimers";
import {
  chatActionErrorMessage,
  forEachWithConcurrency,
  formatOutgoingPrompt,
} from "./chat/chatViewHelpers";
import { useProviderTasks } from "./chat/useProviderTasks";
import { ProviderAccountSwitchConfirmation } from "./chat/ProviderAccountSwitchConfirmation";
import { ProviderApiKeyAccountDialog } from "./settings/ProviderApiKeyAccounts";
import { ProviderAccountSwitchOverlay } from "./chat/ProviderAccountSwitchOverlay";
import { DraftHeroHeadline } from "./chat/DraftHeroHeadline";
import { PullRequestThreadDialog } from "./PullRequestThreadDialog";
import { MessagesTimeline } from "./chat/MessagesTimeline";
import {
  deriveResumableAssistantMessageId,
  deriveResumableRuntimeErrorActivityId,
  TIMELINE_CONTENT_MAX_WIDTH,
} from "./chat/MessagesTimeline.logic";
import { ChatHeader } from "./chat/ChatHeader";
import {
  ChatOverviewCollapsedToggle,
  ChatOverviewPanel,
  type ChatOverviewTerminalEntry,
} from "./chat/ChatOverviewPanel";
import {
  resolveChatOverviewPanelWidth,
  shouldAllowChatOverviewPanel,
} from "./chat/ChatOverviewPanel.logic";
import { TerminalSessionIcon } from "./chat/TerminalSessionIcon";
import { SideChatSessionIcon } from "./chat/SideChatSessionIcon";
import { deriveWorkingTerminalActivity } from "../terminalActivity";
import { requestTerminalGeometryActivation } from "../terminalGeometryActivation";
import { PanelLayoutControls, RightPanelMaximizeControl } from "./chat/PanelLayoutControls";
import {
  ExpandedImagePreviewProvider,
  type ExpandedImagePreview,
} from "./chat/ExpandedImagePreview";
import { THIN_PORTRAIT_MOBILE_MEDIA_QUERY } from "./chat/mobileImageViewer";
import { NoActiveThreadState, SideChatLoadingState } from "./NoActiveThreadState";
import { resolveEffectiveEnvMode, resolveLocalCheckoutBranchMismatch } from "./BranchToolbar.logic";
import {
  getProviderStatusBannerKey,
  ProviderStatusBanner,
  shouldShowProviderStatusBanner,
} from "./chat/ProviderStatusBanner";
import { isHostRepairEligibleThreadError, ThreadErrorBanner } from "./chat/ThreadErrorBanner";
import { ComposerBannerStack, type ComposerBannerStackItem } from "./chat/ComposerBannerStack";
import { ProjectFolderMissingBanner } from "./chat/ProjectFolderMissingBanner";
import { SwitchUsageLockedThreadsDialog } from "./chat/SwitchUsageLockedThreadsDialog";
import { ThreadPausedCard } from "./chat/ThreadPausedCard";
import {
  isProviderAuthenticationPauseActive,
  resolveThreadProviderAuthStatus,
} from "./chat/providerAuthPause";
import {
  CHAT_LOAD_EXPIRATION_MS,
  CHAT_LOAD_FADE_OUT_MS,
  CHAT_LOAD_INDICATOR_DELAY_MS,
  CHAT_LOAD_INDICATOR_FADE_OUT_MS,
  initialChatLoadPhase,
  transitionChatLoadPhase,
  type ChatLoadTransitionPhase,
} from "@t3tools/shared/chatLoadOverlay";
import {
  ChatLoadIndicator,
  chatTimelineTransitionClassName,
  prefersReducedMotion,
} from "./chat/ChatLoadOverlay";
import { ThreadSyncOverlay } from "./chat/ThreadSyncStatusPill";
import {
  deriveProviderUsageReports,
  ProviderUsageBar,
  ProviderUsagePlacementRow,
  providerUsageDetailsSide,
  resolveProviderUsagePlacement,
} from "./chat/ProviderUsageBar";
import { useProviderUsageStore } from "../providerUsageStore";
import {
  MOBILE_COMPOSER_VIEW_TRANSITION_NAME,
  MOBILE_DRAFT_HEADLINE_VIEW_TRANSITION_NAME,
  runMobileComposerTransition,
} from "./chat/draftHeroTransition";
import {
  authoritativeThreadSettingsFingerprint,
  buildExpiredTerminalContextToastCopy,
  buildLocalDraftThread,
  buildLoadingThreadFromShell,
  buildThreadTurnInterruptInput,
  canQueueLocalMessageDuringReconnect,
  collectUserMessageBlobPreviewUrls,
  deriveActiveSessionProviderDriver,
  deriveComposerSendState,
  deriveQueuedGrokMessageIds,
  describeQueuedMessageActionError,
  isHeldMessageStillQueued,
  wasHeldMessageDelivered,
  expireStaleQueuedMessagePromotion,
  nextQueuedMessageToPromote,
  queuedMessageAutoPromoteDelayMs,
  QUEUED_MESSAGE_PROMOTION_STALE_MS,
  isThreadAlreadyExistsError,
  describePendingTurnStart,
  isThreadWorkInterruptible,
  shouldCreateServerThreadForTerminalStart,
  shouldPersistComposerModelDefaults,
  LAST_INVOKED_SCRIPT_BY_PROJECT_KEY,
  LastInvokedScriptByProjectSchema,
  PullRequestDialogState,
  type QueuedMessagePromotionPhases,
  runQueuedMessagePromotion,
  runResumeIncompleteTurn,
  cloneComposerImageForRetry,
  deriveLockedProvider,
  retainClosingSideChatThreadIds,
  shouldAutoFocusComposerOnThreadOpen,
  shouldRestoreComposerFocus,
  resolveDraftThreadCreateModelSelection,
  resolveSendEnvMode,
  revokeBlobPreviewUrl,
  revokeUserMessagePreviewUrls,
  settleQueuedMessagePromotion,
  shouldWriteThreadErrorToCurrentServerThread,
  resolveVisibleServerThreadError,
  startNewThreadForProject,
} from "./ChatView.logic";
import { prepareComposerAttachmentsForSend } from "../voiceNote";
import { runCompactAndContinue } from "../lib/lowContextWarning";
import { resolveThreadSyncPhase, threadSyncBlocksSend, type ThreadSyncPhase } from "../threadSync";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useComposerHandleContext } from "../composerHandleContext";
import { sanitizeThreadErrorMessage } from "~/rpc/transportError";
import { createProviderUsageRefreshCoordinator } from "./settings/providerUsageRefresh";
import { RightPanelSheet } from "./RightPanelSheet";
import { previewEnvironment } from "../state/preview";
import { useAtomCommand } from "../state/use-atom-command";
import { Button } from "./ui/button";
import { ServerUpdateAction } from "./ServerUpdateAction";
import {
  buildVersionMismatchDismissalKey,
  dismissVersionMismatch,
  isVersionMismatchDismissed,
  resolveServerConfigVersionMismatch,
  resolveServerSelfUpdateCapability,
  resolveVersionSkewDirection,
  versionSkewGuidance,
} from "../versionSkew";
import { displayAssetThumbnailUrl, useAssetUrlStates } from "../assets/assetUrls";
import { shouldRouteTranscriptToTerminal } from "../pushToTalk";
import { buildVoiceTranscriptConversationContext } from "../voiceTranscriptCorrection";
import { PersistentThreadTerminalDrawer } from "./chat/PersistentThreadTerminal";
import {
  pasteTextToFocusComposer,
  shouldTypeToFocusComposer,
  TYPE_TO_FOCUS_EDITABLE_SELECTOR,
} from "./chat/typeToFocus";
import { useDraftHeroLayoutTransition } from "./chat/useDraftHeroLayoutTransition";
import { useLocalDispatchState } from "./chat/useLocalDispatchState";
import { VoiceTranscriptionStatusChip } from "./chat/VoiceTranscriptionStatusChip";

const EMPTY_ACTIVITIES: OrchestrationThreadActivity[] = [];
const NO_PENDING_MESSAGE_IDS: ReadonlySet<string> = new Set();
const EMPTY_PROVIDERS: ServerProvider[] = [];
const EMPTY_PROVIDER_SKILLS: ServerProvider["skills"] = [];
const EMPTY_PROVIDER_SLASH_COMMANDS: ServerProvider["slashCommands"] = [];

type SideChatSurface = Extract<RightPanelSurface, { kind: "side-chat" }>;

/** How many side chats one close archives at a time. */
const SIDE_CHAT_ARCHIVE_CONCURRENCY = 4;

const observedAuthoritativeThreadSettings = new Map<string, string>();
const timelineThreadScrollMemory = new Map<string, TimelineThreadScrollMemory>();
const EMPTY_PENDING_FILE_SURFACE_IDS: ReadonlySet<string> = new Set();

type EnvironmentUnavailableState = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connection: EnvironmentConnectionPresentation;
};

type ThreadPlanCatalogEntry = Pick<Thread, "id" | "proposedPlans">;
const EMPTY_OVERVIEW_SIDE_CHATS: ReadonlyArray<ThreadShell> = [];
const EMPTY_OVERVIEW_TERMINALS: ReadonlyArray<ChatOverviewTerminalEntry> = [];

type ChatViewProps =
  | {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      onDiffPanelOpen?: () => void;
      reserveTitleBarControlInset?: boolean;
      forceExpandedMobileComposer?: boolean;
      embeddedSideChat?: boolean;
      /** The right panel holding this embedded side chat fills the window. */
      embeddedPanelMaximized?: boolean;
      hideWorkspaceHeader?: boolean;
      projectScriptsPortalTarget?: HTMLElement | null;
      chatColumnHeader?: ReactNode;
      /** Agent threads keep Chat in the main column and open terminals and side chats in the right panel. */
      agentSurfaces?: boolean;
      /** Owning agent id when rendered on `/agents/$environmentId/$agentId`, so route search updates stay in place. */
      agentId?: string;
      /** The agent's notification area. Undefined uses the shared inbox preview. */
      notificationCard?: ReactNode;
      threadSyncPhase?: ThreadSyncPhase | null;
      /** True while the environment shell bootstrap snapshot has not arrived yet. */
      awaitingBootstrap?: boolean;
      /** Skip the initial blank/fade transition when promoting an already-visible draft thread. */
      skipInitialLoadTransition?: boolean;
      artifactId?: string;
      routeKind: "server";
      draftId?: never;
    }
  | {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      onDiffPanelOpen?: () => void;
      reserveTitleBarControlInset?: boolean;
      forceExpandedMobileComposer?: boolean;
      embeddedSideChat?: boolean;
      /** The right panel holding this embedded side chat fills the window. */
      embeddedPanelMaximized?: boolean;
      hideWorkspaceHeader?: boolean;
      projectScriptsPortalTarget?: HTMLElement | null;
      chatColumnHeader?: ReactNode;
      agentSurfaces?: boolean;
      agentId?: never;
      threadSyncPhase?: never;
      artifactId?: never;
      routeKind: "draft";
      draftId: DraftId;
    };

interface TerminalLaunchContext {
  threadId: ThreadId;
  cwd: string;
  worktreePath: string | null;
}

// Errors surface through two maps (draft-keyed and thread-keyed) whose entries
// can race around promotion, so each write carries its time to let the latest
// one win when they collide.
type LocalThreadErrorEntry = {
  readonly message: string | null;
  readonly at: number;
};

type ChatViewContentProps = ChatViewProps & {
  readonly chatTransitionPhase: ChatLoadTransitionPhase;
  readonly chatTransitionExpired: boolean;
  readonly onChatTransitionSettle: (settledThreadKey: string) => void;
};

function ChatViewContent(props: ChatViewContentProps) {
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
  const rightPanelState = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, activeThreadRef),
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
  const rightPanelSplitDirection =
    rightPanelState.splitDirection === "vertical" ? "vertical" : "horizontal";
  const rightPanelSplitRatio = clampRightPanelSplitRatio(rightPanelState.splitRatio);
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
        rightPanelState.surfaces.flatMap((surface) =>
          surface.kind === "terminal" ? surface.terminalIds : [],
        ),
      ),
    [rightPanelState.surfaces],
  );
  const previewPanelOpen =
    visibleRightPanelPreviewSurface !== null && isPreviewSupportedInRuntime();
  const rightPanelOpen = rightPanelState.isOpen;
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
  const rightPanelMaximized = canMaximizeRightPanel && rightPanelState.maximized === true;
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
    gitStatusQuery.data?.hasWorkingTreeChanges === true ? "unstaged" : "branch";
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

  /**
   * Put the caret back in the composer after something settles.
   *
   * Every caller is an action finishing rather than the user asking to type:
   * a thread opening, a mode or model change, a branch picked, files dropped,
   * the terminal surface closing. On a device with a soft keyboard each of
   * those would slide a keyboard up over the conversation, so the whole family
   * is suppressed at once here rather than at each call site — which is what
   * left some of them still doing it.
   *
   * Focus the user asked for outright does not come through here: tapping the
   * composer, quoting a message, and typing a character to start a draft all
   * go straight to the editor handle.
   */
  const focusComposer = useCallback(() => {
    if (!shouldRestoreComposerFocus({ previewFocused: isPreviewFocused(), usesOnScreenKeyboard }))
      return;
    composerRef.current?.focusAtEnd();
  }, [composerRef, usesOnScreenKeyboard]);
  const scheduleComposerFocus = useCallback(() => {
    window.requestAnimationFrame(() => {
      focusComposer();
    });
  }, [focusComposer]);
  const onTimelineFileDragEnter = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    setIsFileDragOverTimeline(true);
  }, []);
  const onTimelineFileDragOver = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setIsFileDragOverTimeline(true);
  }, []);
  const onTimelineFileDragLeave = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    const nextTarget = event.relatedTarget;
    if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
    setIsFileDragOverTimeline(false);
  }, []);
  const onTimelineFileDrop = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      event.stopPropagation();
      setIsFileDragOverTimeline(false);
      composerRef.current?.addFiles(Array.from(event.dataTransfer.files));
    },
    [composerRef],
  );
  const addTerminalContextToDraft = useCallback(
    (selection: TerminalContextSelection) => {
      composerRef.current?.addTerminalContext(selection);
    },
    [composerRef],
  );
  /**
   * Bring the terminal into view.
   *
   * This used to open a drawer split under the chat. There is no drawer any
   * more — the terminal is a main surface — so the actions that used to need
   * a terminal on screen (split, new, focus) switch to it instead. Callers
   * that already are in terminal mode get a no-op.
   */
  const showTerminalSurface = useCallback(() => {
    // Through handleMainSurfaceChange rather than the store directly: it also
    // launches the first terminal when the thread has none, without which
    // "split" or "new" would switch to an empty workspace.
    handleMainSurfaceChange("terminal");
  }, [handleMainSurfaceChange]);
  const splitTerminal = useCallback(
    (direction: "horizontal" | "vertical" = "horizontal", sourceTerminalId?: string) => {
      if (!activeThreadRef || !activeThreadId || !activeProject) {
        return;
      }
      const sourceId = sourceTerminalId ?? terminalUiState.activeTerminalId;
      const sourceGroup =
        terminalUiState.terminalGroups.find((group) => group.terminalIds.includes(sourceId)) ??
        activeTerminalGroup;
      if ((sourceGroup?.terminalIds.length ?? 0) >= MAX_TERMINALS_PER_GROUP) {
        return;
      }
      const cwdForOpen = gitCwd ?? activeProject.workspaceRoot;
      if (!cwdForOpen) {
        return;
      }
      if (sourceTerminalId && sourceTerminalId !== terminalUiState.activeTerminalId) {
        storeSetActiveTerminal(activeThreadRef, sourceTerminalId);
      }
      const terminalId = nextTerminalId([...activeKnownTerminalIds, ...panelTerminalIds]);
      requestTerminalGeometryActivation(activeThreadRef, terminalId);
      if (direction === "vertical") {
        storeSplitTerminalVertical(activeThreadRef, terminalId);
      } else {
        storeSplitTerminal(activeThreadRef, terminalId);
      }
      setTerminalFocusRequestId((value) => value + 1);
      void persistLocalDraftThread();
      void openTerminalWithRollback(activeThreadRef, terminalId, {
        threadId: activeThreadId,
        terminalId,
        cwd: cwdForOpen,
        ...(activeThreadWorktreePath != null ? { worktreePath: activeThreadWorktreePath } : {}),
        env: projectScriptRuntimeEnv({
          project: { cwd: activeProject.workspaceRoot },
          worktreePath: activeThreadWorktreePath,
        }),
      });
    },
    [
      activeProject,
      activeKnownTerminalIds,
      activeTerminalGroup,
      activeThreadId,
      activeThreadRef,
      openTerminalWithRollback,
      panelTerminalIds,
      persistLocalDraftThread,
      activeThreadWorktreePath,
      gitCwd,
      storeSetActiveTerminal,
      storeSplitTerminal,
      storeSplitTerminalVertical,
      terminalUiState.activeTerminalId,
      terminalUiState.terminalGroups,
    ],
  );
  const createNewTerminal = useCallback(() => {
    if (!activeThreadRef || !activeThreadId || !activeProject) {
      return;
    }
    const cwdForOpen = gitCwd ?? activeProject.workspaceRoot;
    if (!cwdForOpen) {
      return;
    }
    const terminalId = nextTerminalId([...activeKnownTerminalIds, ...panelTerminalIds]);
    requestTerminalGeometryActivation(activeThreadRef, terminalId);
    if (terminalUiState.terminalIds.length === 0) {
      storeNewTerminal(activeThreadRef, terminalId);
    } else {
      // Same rule as the drawer's plus: one layout per thread, never a new group.
      if ((activeTerminalGroup?.terminalIds.length ?? 0) >= MAX_TERMINALS_PER_GROUP) {
        return;
      }
      storeSplitTerminal(activeThreadRef, terminalId);
    }
    setTerminalFocusRequestId((value) => value + 1);
    void persistLocalDraftThread();
    void openTerminalWithRollback(activeThreadRef, terminalId, {
      threadId: activeThreadId,
      terminalId,
      cwd: cwdForOpen,
      ...(activeThreadWorktreePath != null ? { worktreePath: activeThreadWorktreePath } : {}),
      env: projectScriptRuntimeEnv({
        project: { cwd: activeProject.workspaceRoot },
        worktreePath: activeThreadWorktreePath,
      }),
    });
  }, [
    activeProject,
    activeKnownTerminalIds,
    activeThreadId,
    activeThreadRef,
    openTerminalWithRollback,
    panelTerminalIds,
    persistLocalDraftThread,
    activeThreadWorktreePath,
    activeTerminalGroup,
    gitCwd,
    storeNewTerminal,
    storeSplitTerminal,
    terminalUiState.terminalIds.length,
  ]);
  const closeTerminal = useCallback(
    (terminalId: string) => {
      if (!activeThreadId || !activeThreadRef) return;
      const fallbackExitWrite = () =>
        writeTerminal({
          environmentId,
          input: { threadId: activeThreadId, terminalId, data: "exit\n" },
        });
      void (async () => {
        const closeResult = await closeTerminalMutation({
          environmentId,
          input: {
            threadId: activeThreadId,
            terminalId,
            deleteHistory: true,
          },
        });
        if (closeResult._tag === "Failure" && !isAtomCommandInterrupted(closeResult)) {
          await fallbackExitWrite();
        }
      })();
      storeCloseTerminal(activeThreadRef, terminalId);
      setTerminalFocusRequestId((value) => value + 1);
    },
    [
      activeThreadId,
      activeThreadRef,
      closeTerminalMutation,
      environmentId,
      storeCloseTerminal,
      writeTerminal,
    ],
  );
  const {
    runProjectScript,
    saveProjectScript,
    updateProjectScript,
    deleteProjectScript,
    projectActionAgentRequest,
  } = useChatProjectScripts({
    environmentId,
    routeThreadKey,
    activeProject,
    activeThread,
    activeThreadId,
    activeThreadRef,
    isServerThread,
    gitCwd,
    liveThreadActivities:
      routeServerThreadStatus === "live" ? routeServerThreadDetail?.activities : undefined,
    rightPanelSurfaces: rightPanelState.surfaces,
    activeKnownTerminalIds,
    panelTerminalIds,
    runningTerminalIds,
    activeTerminalId: terminalUiState.activeTerminalId,
    terminalMainSurfaceActive,
    runtimeMode,
    interactionMode,
    providerStatuses,
    sideChatChildren,
    composerRef,
    setLastInvokedScriptByProjectId,
    setTerminalUiLaunchContext,
    setTerminalFocusRequestId,
    storeSetMainSurface,
    persistLocalDraftThread,
    openTerminalWithRollback,
    writeTerminal,
    setThreadError,
    backgroundInterruptionFor,
    startThreadTurn,
  });

  const handleRuntimeModeChange = useCallback(
    (mode: RuntimeMode) => {
      if (mode === runtimeMode) return;
      setComposerDraftRuntimeMode(composerDraftTarget, mode);
      if (isLocalDraftThread) {
        setDraftThreadContext(composerDraftTarget, { runtimeMode: mode });
      }
      scheduleComposerFocus();
    },
    [
      isLocalDraftThread,
      runtimeMode,
      scheduleComposerFocus,
      composerDraftTarget,
      setComposerDraftRuntimeMode,
      setDraftThreadContext,
    ],
  );

  const handleInteractionModeChange = useCallback(
    (mode: ProviderInteractionMode) => {
      if (mode === interactionMode) return;
      setComposerDraftInteractionMode(composerDraftTarget, mode);
      if (isLocalDraftThread) {
        setDraftThreadContext(composerDraftTarget, { interactionMode: mode });
      }
      scheduleComposerFocus();
    },
    [
      interactionMode,
      isLocalDraftThread,
      scheduleComposerFocus,
      composerDraftTarget,
      setComposerDraftInteractionMode,
      setDraftThreadContext,
    ],
  );
  const toggleInteractionMode = useCallback(() => {
    handleInteractionModeChange(interactionMode === "plan" ? "default" : "plan");
  }, [handleInteractionModeChange, interactionMode]);
  const dismissPlanSidebarForCurrentTurn = useCallback(() => {
    planSidebarDismissedForTurnRef.current =
      taskList?.turnId ?? panelProposedPlan?.plan.turnId ?? "__dismissed__";
  }, [taskList?.turnId, panelProposedPlan?.plan.turnId]);
  const togglePlanSidebar = useCallback(() => {
    if (!activeThreadRef) return;
    if (planSidebarOpen) {
      dismissPlanSidebarForCurrentTurn();
    } else {
      planSidebarDismissedForTurnRef.current = null;
    }
    if (shouldUsePlanSidebarSheet && secondaryRightPanelSurface?.kind === "plan") {
      useRightPanelStore.getState().activateSurface(activeThreadRef, secondaryRightPanelSurface.id);
    } else {
      useRightPanelStore.getState().toggle(activeThreadRef, "plan");
    }
  }, [
    activeThreadRef,
    dismissPlanSidebarForCurrentTurn,
    planSidebarOpen,
    secondaryRightPanelSurface,
    shouldUsePlanSidebarSheet,
  ]);
  const closePlanSidebar = useCallback(() => {
    if (!activeThreadRef) return;
    useRightPanelStore.getState().close(activeThreadRef);
    dismissPlanSidebarForCurrentTurn();
  }, [activeThreadRef, dismissPlanSidebarForCurrentTurn]);
  const createBrowserSurface = useCallback(() => {
    if (!activeThreadRef) return;
    void addBrowserSurface({ threadRef: activeThreadRef, openPreview });
  }, [activeThreadRef, openPreview]);
  const addDiffSurface = useCallback(() => {
    if (!activeThreadRef || !isServerThread || !isGitRepo) return;
    if (planSidebarOpen) {
      dismissPlanSidebarForCurrentTurn();
    }
    useRightPanelStore.getState().open(activeThreadRef, "diff");
    onDiffPanelOpen?.();
  }, [
    activeThreadRef,
    dismissPlanSidebarForCurrentTurn,
    isGitRepo,
    isServerThread,
    onDiffPanelOpen,
    planSidebarOpen,
  ]);
  const addFilesSurface = useCallback(() => {
    if (!activeThreadRef || !activeProject) return;
    useRightPanelStore.getState().open(activeThreadRef, "files");
  }, [activeProject, activeThreadRef]);
  const addCodeSurface = useCallback(() => {
    if (!activeThreadRef || !activeProject) return;
    useRightPanelStore.getState().open(activeThreadRef, "code");
  }, [activeProject, activeThreadRef]);
  const addSimulatorSurface = useCallback(() => {
    if (!activeThreadRef || !isPreviewSupportedInRuntime()) return;
    useRightPanelStore.getState().openSimulator(activeThreadRef, null);
  }, [activeThreadRef]);
  const openFileInCodeSurface = useCallback(
    (relativePath: string, line?: number) => {
      if (!activeThreadRef || !activeProject) return;
      const targetThreadRef = activeThreadRef;
      const targetThreadKey = scopedThreadKey(targetThreadRef);
      const targetEnvId = activeProject.environmentId;
      const targetProjectRoot = activeWorkspaceRoot;
      void import("./code/codeIdeStore").then(
        async ({ isSameWorkspaceRoot, selectThreadCodeIdeState, useCodeIdeStore }) => {
          const store = useCodeIdeStore.getState();
          const currentIde = selectThreadCodeIdeState(store.byThreadKey, targetThreadRef);
          const isExternal =
            currentIde.customRootPath !== null &&
            !isSameWorkspaceRoot(currentIde.customRootPath, targetProjectRoot);
          if (isExternal) {
            const oldDirty = pendingCodePathsByThreadKeyRef.current.get(targetThreadKey);
            if (oldDirty && oldDirty.size > 0) {
              codeSurfaceSaveControlRef.current?.pauseAutoSave();
              const confirmed = await confirmInApp(
                "Code IDE has unsaved edits in an external folder. Switch back to the project folder and discard unsaved edits?",
                { confirmLabel: "Switch to project" },
              );
              if (!confirmed) {
                codeSurfaceSaveControlRef.current?.resumeAutoSave();
                return;
              }
              codeSurfaceSaveControlRef.current?.discard();
              if (currentIde.customRootPath) {
                const { clearProjectFileQueryData } =
                  await import("./files/projectFilesQueryState");
                for (const dirtyPath of oldDirty) {
                  clearProjectFileQueryData(targetEnvId, currentIde.customRootPath, dirtyPath);
                }
              }
              clearCodePendingForThread(targetThreadKey);
            }
            store.setCustomRootPath(targetThreadRef, targetEnvId, null, targetProjectRoot);
          }
          store.openFile(targetThreadRef, relativePath, line !== undefined ? { line } : undefined);
          useRightPanelStore.getState().open(targetThreadRef, "code");
        },
      );
    },
    [activeProject, activeThreadRef, activeWorkspaceRoot, clearCodePendingForThread],
  );
  const syncArtifactRoute = useCallback(
    (surface: RightPanelSurface | null) => {
      if (routeKind !== "server" || embeddedSideChat || routeThreadRef === null) return;
      const artifactId = surface?.kind === "artifact" ? surface.resourceId : null;
      if (artifactId === requestedArtifactId) return;
      const target = resolveArtifactRouteNavigation({
        agentSurfaces,
        agentId,
        routeThreadRef,
        artifactId,
      });
      if (target === null) return;
      void navigate(target);
    },
    [
      agentId,
      agentSurfaces,
      embeddedSideChat,
      navigate,
      requestedArtifactId,
      routeKind,
      routeThreadRef,
    ],
  );
  const openArtifactSurface = useCallback(
    (target: { readonly summary: ThreadArtifactSummary }) => {
      if (!activeThreadRef) return;
      const artifactOwnerThreadId =
        activeThread?.isSideChat === true && activeThread.sideChatParentThreadId
          ? activeThread.sideChatParentThreadId
          : activeThreadRef.threadId;
      if (
        target.summary.artifact.threadId !== activeThreadRef.threadId &&
        target.summary.artifact.threadId !== artifactOwnerThreadId
      ) {
        return;
      }
      useRightPanelStore
        .getState()
        .openArtifact(
          activeThreadRef,
          target.summary.artifact.artifactId,
          target.summary.artifact.currentRevision,
          target.summary.artifact.title,
        );
      syncArtifactRoute({
        id: `artifact:${target.summary.artifact.artifactId}`,
        kind: "artifact",
        resourceId: target.summary.artifact.artifactId,
        revision: target.summary.artifact.currentRevision,
        title: target.summary.artifact.title,
      });
    },
    [
      activeThread?.isSideChat,
      activeThread?.sideChatParentThreadId,
      activeThreadRef,
      syncArtifactRoute,
    ],
  );
  const addSideChatSurface = useCallback(() => {
    if (!activeThreadRef || !sideChatAvailable) return;
    void forkThreadAction(activeThreadRef, { asSideChat: true, navigate: !agentSurfaces }).then(
      (result) => {
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to open side chat",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
      },
    );
  }, [activeThreadRef, agentSurfaces, forkThreadAction, sideChatAvailable]);
  const openFileSurface = useCallback(
    (relativePath: string) => {
      if (!activeThreadRef || !activeProject) return;
      useRightPanelStore.getState().openFile(activeThreadRef, relativePath);
    },
    [activeProject, activeThreadRef],
  );
  const togglePreviewPanel = useCallback(() => {
    if (!activeThreadRef || !isPreviewSupportedInRuntime()) return;
    if (previewPanelOpen) {
      useRightPanelStore.getState().close(activeThreadRef);
      return;
    }
    const activeTabId = activePreviewState.activeTabId;
    const browserTabId =
      activeTabId && activePreviewState.sessions[activeTabId]?.simulator === undefined
        ? activeTabId
        : (Object.values(activePreviewState.sessions)
            .filter((session) => session.simulator === undefined)
            .toSorted((left, right) => left.updatedAt.localeCompare(right.updatedAt))
            .at(-1)?.tabId ?? null);
    if (browserTabId) {
      useRightPanelStore.getState().openBrowser(activeThreadRef, browserTabId);
    } else {
      createBrowserSurface();
    }
  }, [
    activePreviewState.activeTabId,
    activePreviewState.sessions,
    activeThreadRef,
    createBrowserSurface,
    previewPanelOpen,
  ]);
  const closePreviewPanel = useCallback(() => {
    if (activeThreadRef) {
      useRightPanelStore.getState().close(activeThreadRef);
    }
  }, [activeThreadRef]);
  const addTerminalSurface = useCallback(() => {
    if (!activeThreadRef || !activeThreadId || !activeProject) return;
    const cwd = gitCwd ?? activeProject.workspaceRoot;
    const terminalId = nextTerminalId([...activeKnownTerminalIds, ...panelTerminalIds]);
    // Every terminal shares one surface, so the rollback has to target that id.
    // Building `terminal:${terminalId}` here matched nothing, which left a dead
    // tab behind whenever opening the terminal failed.
    const surfaceId = THREAD_TERMINAL_SURFACE_ID;
    requestTerminalGeometryActivation(activeThreadRef, terminalId, "right-panel");
    useTerminalUiStateStore.getState().ensureTerminal(activeThreadRef, terminalId);
    useRightPanelStore.getState().openTerminal(activeThreadRef, terminalId);
    void persistLocalDraftThread();
    setTerminalFocusRequestId((value) => value + 1);
    void openTerminalWithRollback(
      activeThreadRef,
      terminalId,
      {
        threadId: activeThreadId,
        terminalId,
        cwd,
        ...(activeThreadWorktreePath != null ? { worktreePath: activeThreadWorktreePath } : {}),
        env: projectScriptRuntimeEnv({
          project: { cwd: activeProject.workspaceRoot },
          worktreePath: activeThreadWorktreePath,
        }),
      },
      () => useRightPanelStore.getState().closeTerminal(activeThreadRef, surfaceId, terminalId),
    );
  }, [
    activeKnownTerminalIds,
    activeProject,
    activeThreadId,
    activeThreadRef,
    activeThreadWorktreePath,
    gitCwd,
    openTerminalWithRollback,
    panelTerminalIds,
    persistLocalDraftThread,
  ]);
  const activatePanelTerminal = useCallback(
    (terminalId: string) => {
      if (!activeThreadRef || !visibleRightPanelTerminalSurface) return;
      requestTerminalGeometryActivation(activeThreadRef, terminalId, "right-panel");
      useRightPanelStore
        .getState()
        .activateTerminal(activeThreadRef, visibleRightPanelTerminalSurface.id, terminalId);
      setTerminalFocusRequestId((value) => value + 1);
    },
    [activeThreadRef, visibleRightPanelTerminalSurface],
  );
  const closePanelTerminal = useCallback(
    (terminalId: string) => {
      if (!activeThreadRef || !visibleRightPanelTerminalSurface) return;
      void closeTerminalMutation({
        environmentId: activeThreadRef.environmentId,
        input: { threadId: activeThreadRef.threadId, terminalId, deleteHistory: true },
      });
      storeCloseTerminal(activeThreadRef, terminalId);
      useRightPanelStore
        .getState()
        .closeTerminal(activeThreadRef, visibleRightPanelTerminalSurface.id, terminalId);
      setTerminalFocusRequestId((value) => value + 1);
    },
    [activeThreadRef, closeTerminalMutation, storeCloseTerminal, visibleRightPanelTerminalSurface],
  );
  const notifySecondarySurfaceActivated = useCallback(
    (surface: RightPanelSurface | null | undefined) => {
      if (!activeThreadRef || !surface) return;
      if (surface.kind === "preview" && surface.resourceId) {
        setActivePreviewTab(activeThreadRef, surface.resourceId);
      }
      if (surface.kind === "diff" && !diffOpen) {
        onDiffPanelOpen?.();
      }
      if (surface.kind === "terminal") {
        requestTerminalGeometryActivation(activeThreadRef, surface.activeTerminalId, "right-panel");
      }
    },
    [activeThreadRef, diffOpen, onDiffPanelOpen],
  );
  const openRightPanelSurfaceInSplit = useCallback(
    (surface: RightPanelSurface) => {
      if (!activeThreadRef) return;
      useRightPanelStore.getState().openInSplit(activeThreadRef, surface.id);
      notifySecondarySurfaceActivated(surface);
    },
    [activeThreadRef, notifySecondarySurfaceActivated],
  );
  const toggleRightPanelSplit = useCallback(() => {
    if (!activeThreadRef) return;
    useRightPanelStore.getState().toggleSplit(activeThreadRef);
    const nextSecondary = selectSecondaryRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      activeThreadRef,
    );
    notifySecondarySurfaceActivated(nextSecondary);
  }, [activeThreadRef, notifySecondarySurfaceActivated]);
  const toggleRightPanelSplitDirection = useCallback(() => {
    if (!activeThreadRef) return;
    useRightPanelStore
      .getState()
      .setSplitDirection(
        activeThreadRef,
        rightPanelSplitDirection === "horizontal" ? "vertical" : "horizontal",
      );
  }, [activeThreadRef, rightPanelSplitDirection]);
  const setRightPanelSplitRatio = useCallback(
    (ratio: number) => {
      if (!activeThreadRef) return;
      useRightPanelStore.getState().setSplitRatio(activeThreadRef, ratio);
    },
    [activeThreadRef],
  );
  const setRightPanelWidth = useCallback(
    (width: number) => {
      if (!activeThreadRef) return;
      useRightPanelStore.getState().setPanelWidth(activeThreadRef, width);
    },
    [activeThreadRef],
  );
  const swapRightPanelSplitPanes = useCallback(() => {
    if (!activeThreadRef) return;
    useRightPanelStore.getState().swapSplitPanes(activeThreadRef);
  }, [activeThreadRef]);
  const closeRightPanelSplit = useCallback(() => {
    if (!activeThreadRef) return;
    useRightPanelStore.getState().closeSplit(activeThreadRef);
  }, [activeThreadRef]);
  const selectSecondaryRightPanelSurfaceById = useCallback(
    (surfaceId: string) => {
      if (!activeThreadRef) return;
      useRightPanelStore.getState().activateSurfaceInPane(activeThreadRef, surfaceId, "secondary");
      const target = rightPanelState.surfaces.find((surface) => surface.id === surfaceId);
      notifySecondarySurfaceActivated(target);
    },
    [activeThreadRef, notifySecondarySurfaceActivated, rightPanelState.surfaces],
  );
  const openKindInRightPanelSplit = useCallback(
    (kind: "browser" | "simulator" | "code" | "diff" | "files" | "terminal" | "side-chat") => {
      if (!activeThreadRef) return;
      if (kind === "simulator") {
        useRightPanelStore.getState().openSimulatorInSplit(activeThreadRef, null);
        return;
      }
      if (kind === "browser") {
        void addBrowserSurface({
          threadRef: activeThreadRef,
          openPreview,
          openInSplit: true,
        }).then((result) => {
          if (result._tag === "Success") {
            const nextSecondary = selectSecondaryRightPanelSurface(
              useRightPanelStore.getState().byThreadKey,
              activeThreadRef,
            );
            notifySecondarySurfaceActivated(nextSecondary);
          }
        });
        return;
      }
      const store = useRightPanelStore.getState();
      const previousPrimaryId = selectActiveRightPanelSurface(
        store.byThreadKey,
        activeThreadRef,
      )?.id;
      const dockLatestAsSecondary = () => {
        if (!previousPrimaryId) return;
        const updated = selectThreadRightPanelState(
          useRightPanelStore.getState().byThreadKey,
          activeThreadRef,
        );
        const newlyOpenedId = updated.activeSurfaceId;
        if (newlyOpenedId && newlyOpenedId !== previousPrimaryId) {
          useRightPanelStore.getState().activateSurface(activeThreadRef, previousPrimaryId);
          useRightPanelStore.getState().openInSplit(activeThreadRef, newlyOpenedId);
          const nextSecondary = selectSecondaryRightPanelSurface(
            useRightPanelStore.getState().byThreadKey,
            activeThreadRef,
          );
          notifySecondarySurfaceActivated(nextSecondary);
        }
      };
      if (kind === "side-chat") {
        if (!sideChatAvailable) return;
        void forkThreadAction(activeThreadRef, { asSideChat: true, navigate: !agentSurfaces }).then(
          (result) => {
            if (result._tag === "Success") {
              dockLatestAsSecondary();
            } else if (!isAtomCommandInterrupted(result)) {
              const error = squashAtomCommandFailure(result);
              toastManager.add(
                stackedThreadToast({
                  type: "error",
                  title: "Failed to open side chat",
                  description: error instanceof Error ? error.message : "An error occurred.",
                }),
              );
            }
          },
        );
        return;
      }
      if (kind === "diff") {
        addDiffSurface();
      } else if (kind === "code") {
        addCodeSurface();
      } else if (kind === "files") {
        addFilesSurface();
      } else if (kind === "terminal") {
        addTerminalSurface();
      }
      dockLatestAsSecondary();
    },
    [
      activeThreadRef,
      addCodeSurface,
      addDiffSurface,
      addFilesSurface,
      addTerminalSurface,
      agentSurfaces,
      forkThreadAction,
      notifySecondarySurfaceActivated,
      openPreview,
      sideChatAvailable,
    ],
  );
  const activateRightPanelSurface = useCallback(
    (surface: RightPanelSurface) => {
      if (!activeThreadRef) return;
      if (surface.kind === "plan") {
        planSidebarDismissedForTurnRef.current = null;
      } else if (planSidebarOpen) {
        dismissPlanSidebarForCurrentTurn();
      }
      useRightPanelStore.getState().activateSurface(activeThreadRef, surface.id);
      if (surface.kind === "preview" && surface.resourceId) {
        setActivePreviewTab(activeThreadRef, surface.resourceId);
      }
      if (surface.kind === "terminal") {
        requestTerminalGeometryActivation(activeThreadRef, surface.activeTerminalId, "right-panel");
        setTerminalFocusRequestId((value) => value + 1);
      }
      if (surface.kind === "diff" && !diffOpen) {
        onDiffPanelOpen?.();
      }
      syncArtifactRoute(surface);
    },
    [
      activeThreadRef,
      diffOpen,
      dismissPlanSidebarForCurrentTurn,
      onDiffPanelOpen,
      planSidebarOpen,
      syncArtifactRoute,
    ],
  );
  const openWorkingSideChat = useCallback(() => {
    if (!activeThreadRef) return;
    const threadId = activeSideChatActivity?.threadIds[0];
    if (!threadId) return;
    const thread = sideChatChildShells.find((entry) => entry.id === threadId);
    if (!thread) return;
    useRightPanelStore
      .getState()
      .openSideChat(activeThreadRef, thread.id, sideChatDisplayTitle(thread.title));
  }, [activeSideChatActivity?.threadIds, activeThreadRef, sideChatChildShells]);
  const openWorkingTerminal = useCallback(() => {
    if (!routeThreadRef) return;
    const terminalId = activeTerminalActivity?.terminalIds[0];
    requestTerminalGeometryActivation(
      routeThreadRef,
      terminalId,
      agentSurfaces ? "right-panel" : "drawer",
    );
    setTerminalFocusRequestId((value) => value + 1);
    if (agentSurfaces) {
      if (terminalId) {
        const panel = useRightPanelStore.getState();
        const surface = rightPanelState.surfaces.find(
          (entry) => entry.kind === "terminal" && entry.terminalIds.includes(terminalId),
        );
        if (surface?.kind === "terminal") {
          panel.activateTerminal(routeThreadRef, surface.id, terminalId);
          panel.activateSurface(routeThreadRef, surface.id);
        } else {
          panel.openTerminal(routeThreadRef, terminalId);
        }
      }
      return;
    }
    storeSetMainSurface(routeThreadRef, "terminal");
    if (terminalId) {
      storeSetActiveTerminal(routeThreadRef, terminalId);
    }
  }, [
    activeTerminalActivity?.terminalIds,
    agentSurfaces,
    rightPanelState.surfaces,
    routeThreadRef,
    storeSetActiveTerminal,
    storeSetMainSurface,
  ]);
  const overviewPanelAllowed = shouldAllowChatOverviewPanel({
    embeddedSideChat,
    embeddedPanelMaximized,
    rightPanelOpen: visibleRightPanelOpen,
    terminalMainSurfaceActive,
    isDraftHeroState,
    compactLayout: shouldUsePlanSidebarSheet,
  });
  useEffect(() => {
    if (!overviewPanelAllowed || !chatMainPaneEl) {
      setOverviewPanelWidth(null);
      return;
    }
    const updateWidth = (width: number, height: number) => {
      const nextWidth = resolveChatOverviewPanelWidth(width, height);
      setOverviewPanelWidth((current) => (current === nextWidth ? current : nextWidth));
    };
    const initialRect = chatMainPaneEl.getBoundingClientRect();
    updateWidth(initialRect.width, initialRect.height);
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      updateWidth(entry.contentRect.width, entry.contentRect.height);
    });
    observer.observe(chatMainPaneEl);
    return () => {
      observer.disconnect();
    };
  }, [chatMainPaneEl, overviewPanelAllowed]);
  const overviewSideChats = useMemo(
    () => sideChatChildShells.filter((thread) => !closingSideChatThreadIds.has(thread.id)),
    [closingSideChatThreadIds, sideChatChildShells],
  );
  const overviewTerminals = useMemo<ChatOverviewTerminalEntry[]>(() => {
    const runningSet = new Set(runningTerminalIds);
    return activeKnownTerminalIds.map((terminalId) => ({
      terminalId,
      label: activeTerminalLabelsById.get(terminalId) ?? terminalId,
      running: runningSet.has(terminalId),
    }));
  }, [activeKnownTerminalIds, activeTerminalLabelsById, runningTerminalIds]);
  // The panel the overview's actions open into. A maximized side chat has no
  // panel of its own: it sits in its parent's, which also holds its browser.
  const overviewPanelRef = useRightPanelOwnerRef(activeThreadRef);
  const overviewPreviewState = useThreadPreviewState(overviewPanelRef);
  const overviewBrowserTabs = useMemo(
    () =>
      Object.values(overviewPreviewState.sessions).filter(
        (session) => session.simulator === undefined,
      ),
    [overviewPreviewState.sessions],
  );
  const overviewHasActiveIndicator =
    activeSideChatActivity !== null ||
    activeTerminalActivity !== null ||
    runningBackgroundTasks.length > 0 ||
    gitStatusQuery.data?.hasWorkingTreeChanges === true;
  const overviewRemoteEnvironmentLabel =
    activeEnvironment &&
    primaryEnvironmentId !== null &&
    activeEnvironment.environmentId !== primaryEnvironmentId
      ? activeEnvironment.label
      : null;
  const openOverviewSideChat = useCallback(
    (sideChat: ThreadShell) => {
      if (!activeThreadRef) return;
      useRightPanelStore
        .getState()
        .openSideChat(activeThreadRef, sideChat.id, sideChatDisplayTitle(sideChat.title));
    },
    [activeThreadRef],
  );
  const openOverviewPlan = useCallback(() => {
    if (!activeThreadRef) return;
    planSidebarDismissedForTurnRef.current = null;
    useRightPanelStore.getState().open(activeThreadRef, "plan");
  }, [activeThreadRef]);
  const openOverviewTerminal = useCallback(
    (terminalId: string) => {
      if (!routeThreadRef) return;
      const openInRightPanel = agentSurfaces || panelTerminalIds.has(terminalId);
      requestTerminalGeometryActivation(
        routeThreadRef,
        terminalId,
        openInRightPanel ? "right-panel" : "drawer",
      );
      setTerminalFocusRequestId((value) => value + 1);
      if (openInRightPanel) {
        const panel = useRightPanelStore.getState();
        const surface = rightPanelState.surfaces.find(
          (entry) => entry.kind === "terminal" && entry.terminalIds.includes(terminalId),
        );
        if (surface?.kind === "terminal") {
          panel.activateTerminal(routeThreadRef, surface.id, terminalId);
          panel.activateSurface(routeThreadRef, surface.id);
        } else {
          panel.openTerminal(routeThreadRef, terminalId);
        }
        return;
      }
      storeSetMainSurface(routeThreadRef, "terminal");
      storeSetActiveTerminal(routeThreadRef, terminalId);
    },
    [
      agentSurfaces,
      panelTerminalIds,
      rightPanelState.surfaces,
      routeThreadRef,
      storeSetActiveTerminal,
      storeSetMainSurface,
    ],
  );
  const openOverviewPort = useCallback(
    (port: DiscoveredLocalServer) => {
      if (!overviewPanelRef) return;
      void openDiscoveredPort({ threadRef: overviewPanelRef, port, openPreview });
    },
    [overviewPanelRef, openPreview],
  );
  const openOverviewBrowserTab = useCallback(
    (tabId: string) => {
      if (!overviewPanelRef) return;
      useRightPanelStore.getState().openBrowser(overviewPanelRef, tabId);
      setActivePreviewTab(overviewPanelRef, tabId);
    },
    [overviewPanelRef],
  );
  // Side chats share their parent's project and worktree, so a file means the
  // same thing in the parent's panel.
  const openOverviewFile = useCallback(
    (relativePath: string) => {
      if (!overviewPanelRef || !activeProject) return;
      useRightPanelStore.getState().openFile(overviewPanelRef, relativePath);
    },
    [activeProject, overviewPanelRef],
  );
  const openOverviewFiles = useCallback(() => {
    if (!overviewPanelRef || !activeProject) return;
    useRightPanelStore.getState().open(overviewPanelRef, "files");
  }, [activeProject, overviewPanelRef]);
  const openEmbeddedOverviewArtifact = useCallback(
    (target: { readonly summary: ThreadArtifactSummary }) => {
      if (!overviewPanelRef) return;
      useRightPanelStore
        .getState()
        .openArtifact(
          overviewPanelRef,
          target.summary.artifact.artifactId,
          target.summary.artifact.currentRevision,
          target.summary.artifact.title,
        );
    },
    [overviewPanelRef],
  );
  const collapseOverviewPanel = useCallback(() => {
    setChatOverviewPanelCollapsed(true);
  }, [setChatOverviewPanelCollapsed]);
  const expandOverviewPanel = useCallback(() => {
    setChatOverviewPanelCollapsed(false);
  }, [setChatOverviewPanelCollapsed]);
  const toggleRightPanel = useCallback(() => {
    if (!activeThreadRef) return;
    if (rightPanelOpen) {
      if (planSidebarOpen) {
        closePlanSidebar();
      } else {
        closePreviewPanel();
      }
      return;
    }
    useRightPanelStore.getState().toggleVisibility(activeThreadRef);
  }, [activeThreadRef, closePlanSidebar, closePreviewPanel, planSidebarOpen, rightPanelOpen]);
  const toggleRightPanelMaximized = useCallback(() => {
    if (!canMaximizeRightPanel || !activeThreadRef) return;
    useRightPanelStore.getState().setMaximized(activeThreadRef, !rightPanelMaximized);
  }, [activeThreadRef, canMaximizeRightPanel, rightPanelMaximized]);
  /**
   * Archives side chats the person already agreed to close, all at once.
   *
   * Closing used to queue one "Archive side chat?" dialog per tab, so "Close
   * all" over twenty side chats was twenty clicks and twenty toasts. The close
   * confirmation now covers them; here they archive a few at a time, the tabs
   * go as each one succeeds, and one toast sums up the result.
   */
  const archiveSideChatSurfaces = useCallback(
    (surfaces: readonly SideChatSurface[]) => {
      if (!activeThreadRef || surfaces.length === 0) return;
      const parentThreadRef = activeThreadRef;
      setClosingSideChatThreadIds((current) => {
        const next = new Set(current);
        for (const surface of surfaces) next.add(surface.resourceId);
        return next;
      });
      void (async () => {
        let archived = 0;
        const notArchived: string[] = [];
        const failures: { readonly title: string; readonly message: string }[] = [];
        await forEachWithConcurrency(surfaces, SIDE_CHAT_ARCHIVE_CONCURRENCY, async (surface) => {
          const sideChatThreadRef = scopeThreadRef(
            parentThreadRef.environmentId,
            ThreadId.make(surface.resourceId),
          );
          // One chat may offer to stop its running servers; a batch does not
          // ask once per chat.
          const result = await archiveThreadAction(sideChatThreadRef, {
            quiet: surfaces.length > 1,
            knownSideChat: true,
          }).catch((error: unknown) => ({ _tag: "Thrown" as const, error }));
          if (result._tag === "Success") {
            archived += 1;
            useRightPanelStore.getState().closeSurface(parentThreadRef, surface.id);
            return;
          }
          notArchived.push(surface.resourceId);
          if (result._tag === "Thrown") {
            failures.push({
              title: surface.title,
              message: result.error instanceof Error ? result.error.message : "An error occurred.",
            });
            return;
          }
          if (isAtomCommandInterrupted(result)) return;
          const error = squashAtomCommandFailure(result);
          failures.push({
            title: surface.title,
            message: error instanceof Error ? error.message : "An error occurred.",
          });
        });

        if (notArchived.length > 0) {
          setClosingSideChatThreadIds((current) => {
            const next = new Set(current);
            for (const id of notArchived) next.delete(id);
            return next;
          });
        }
        const nextSurface = selectActiveRightPanelSurface(
          useRightPanelStore.getState().byThreadKey,
          parentThreadRef,
        );
        if (nextSurface?.kind === "preview" && nextSurface.resourceId) {
          setActivePreviewTab(parentThreadRef, nextSurface.resourceId);
        }
        if (archived > 0) {
          toastManager.add({
            id: "side-chat-archive-result",
            type: "success",
            title: archived === 1 ? "Side chat archived" : `${archived} side chats archived`,
          });
        }
        const firstFailure = failures[0];
        if (firstFailure !== undefined) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title:
                failures.length === 1
                  ? `Failed to archive “${firstFailure.title}”`
                  : `Failed to archive ${failures.length} of ${surfaces.length} side chats`,
              description: firstFailure.message,
            }),
          );
        }
      })();
    },
    [activeThreadRef, archiveThreadAction],
  );
  const promoteSideChatSurface = useCallback(
    async (surface: Extract<RightPanelSurface, { kind: "side-chat" }>) => {
      if (
        !activeThreadRef ||
        !activeProject ||
        isAgentsProjectId(activeProject.id) ||
        promotingSideChatThreadId !== null
      )
        return;
      // Promotion is one-way: a promoted thread cannot become a side chat
      // again, so a misclick on the header button must not commit it.
      const confirmed = await confirmInApp(SIDE_CHAT_PROMOTION_CONFIRMATION, {
        confirmLabel: "Promote",
      });
      if (!confirmed) return;
      const sideChatThreadRef = scopeThreadRef(
        activeThreadRef.environmentId,
        ThreadId.make(surface.resourceId),
      );
      setPromotingSideChatThreadId(surface.resourceId);
      const result = await promoteSideChatAction(sideChatThreadRef);
      setPromotingSideChatThreadId(null);
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to promote side chat",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
        return;
      }
      useRightPanelStore.getState().closeSurface(activeThreadRef, surface.id);
      toastManager.add({ type: "success", title: "Side chat promoted to a thread" });
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(sideChatThreadRef),
      });
    },
    [activeThreadRef, activeProject, navigate, promoteSideChatAction, promotingSideChatThreadId],
  );
  const cleanupRightPanelSurfaces = useCallback(
    (surfaces: readonly RightPanelSurface[]) => {
      if (!activeThreadRef) return;
      if (surfaces.some((surface) => surface.kind === "plan")) {
        dismissPlanSidebarForCurrentTurn();
      }

      const sideChats: SideChatSurface[] = [];
      for (const surface of surfaces) {
        if ((surface.kind === "preview" || surface.kind === "simulator") && surface.resourceId) {
          void closePreviewSession({
            closePreview,
            snapshot: activePreviewState.sessions[surface.resourceId] ?? null,
            tabId: surface.resourceId,
            threadRef: activeThreadRef,
          });
        }
        if (surface.kind === "terminal") {
          for (const terminalId of surface.terminalIds) {
            storeCloseTerminal(activeThreadRef, terminalId);
            void closeTerminalMutation({
              environmentId: activeThreadRef.environmentId,
              input: { threadId: activeThreadRef.threadId, terminalId, deleteHistory: true },
            });
          }
        }
        if (surface.kind === "side-chat") {
          sideChats.push(surface);
          continue;
        }
        useRightPanelStore.getState().closeSurface(activeThreadRef, surface.id);
      }
      archiveSideChatSurfaces(sideChats);
    },
    [
      activeThreadRef,
      activePreviewState.sessions,
      closePreview,
      closeTerminalMutation,
      dismissPlanSidebarForCurrentTurn,
      archiveSideChatSurfaces,
      storeCloseTerminal,
    ],
  );
  const syncActivePreviewSurface = useCallback(() => {
    if (!activeThreadRef) return;
    const nextActiveSurface = selectActiveRightPanelSurface(
      useRightPanelStore.getState().byThreadKey,
      activeThreadRef,
    );
    if (nextActiveSurface?.kind === "preview" && nextActiveSurface.resourceId) {
      setActivePreviewTab(activeThreadRef, nextActiveSurface.resourceId);
    }
  }, [activeThreadRef]);
  const syncActiveArtifactRoute = useCallback(() => {
    if (!activeThreadRef) return;
    syncArtifactRoute(
      selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, activeThreadRef),
    );
  }, [activeThreadRef, syncArtifactRoute]);
  /**
   * Asks before a person closes tabs that hold live state, and answers with
   * the subset still open afterwards. Only the tab strip's own close actions
   * come through here: an agent's `preview_close` and an expiring tab close on
   * other paths and never ask. The list is re-read after the answer because an
   * agent may have closed one of them while the dialog was open.
   */
  const confirmUserClose = useCallback(
    async (
      surfaces: readonly RightPanelSurface[],
    ): Promise<readonly RightPanelSurface[] | null> => {
      if (!activeThreadRef) return null;
      const confirmation = describeRightPanelCloseConfirmation(surfaces);
      if (
        confirmation !== null &&
        !(await confirmInApp(confirmation.message, { confirmLabel: confirmation.confirmLabel }))
      ) {
        return null;
      }
      const stillOpen = new Set(
        selectThreadRightPanelState(
          useRightPanelStore.getState().byThreadKey,
          activeThreadRef,
        ).surfaces.map((entry) => entry.id),
      );
      return surfaces.filter((surface) => stillOpen.has(surface.id));
    },
    [activeThreadRef],
  );
  const closeRightPanelSurface = useCallback(
    async (surface: RightPanelSurface) => {
      if (!activeThreadRef) return;
      const surfaces = await confirmUserClose([surface]);
      if (surfaces === null) return;
      cleanupRightPanelSurfaces(surfaces);
      syncActivePreviewSurface();
      syncActiveArtifactRoute();
    },
    [
      activeThreadRef,
      cleanupRightPanelSurfaces,
      confirmUserClose,
      syncActiveArtifactRoute,
      syncActivePreviewSurface,
    ],
  );
  const closeOtherRightPanelSurfaces = useCallback(
    async (surface: RightPanelSurface) => {
      if (!activeThreadRef) return;
      const surfaces = await confirmUserClose(
        rightPanelState.surfaces.filter((entry) => entry.id !== surface.id),
      );
      if (surfaces === null) return;
      cleanupRightPanelSurfaces(surfaces);
      const nextActive = selectActiveRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        activeThreadRef,
      );
      syncActivePreviewSurface();
      syncArtifactRoute(nextActive);
    },
    [
      activeThreadRef,
      cleanupRightPanelSurfaces,
      confirmUserClose,
      rightPanelState.surfaces,
      syncArtifactRoute,
      syncActivePreviewSurface,
    ],
  );
  const closeRightPanelSurfacesToRight = useCallback(
    async (surface: RightPanelSurface) => {
      if (!activeThreadRef) return;
      const surfaceIndex = rightPanelState.surfaces.findIndex((entry) => entry.id === surface.id);
      if (surfaceIndex < 0) return;
      const surfaces = await confirmUserClose(rightPanelState.surfaces.slice(surfaceIndex + 1));
      if (surfaces === null) return;
      cleanupRightPanelSurfaces(surfaces);
      const nextActive = selectActiveRightPanelSurface(
        useRightPanelStore.getState().byThreadKey,
        activeThreadRef,
      );
      syncActivePreviewSurface();
      syncArtifactRoute(nextActive);
    },
    [
      activeThreadRef,
      cleanupRightPanelSurfaces,
      confirmUserClose,
      rightPanelState.surfaces,
      syncArtifactRoute,
      syncActivePreviewSurface,
    ],
  );
  const closeAllRightPanelSurfaces = useCallback(async () => {
    if (!activeThreadRef) return;
    const surfaces = await confirmUserClose(rightPanelState.surfaces);
    if (surfaces === null) return;
    cleanupRightPanelSurfaces(surfaces);
    syncActiveArtifactRoute();
  }, [
    activeThreadRef,
    cleanupRightPanelSurfaces,
    confirmUserClose,
    rightPanelState.surfaces,
    syncActiveArtifactRoute,
  ]);
  const reorderRightPanelSurface = useCallback(
    (surface: RightPanelSurface, overSurfaceId: string) => {
      if (!activeThreadRef) return;
      useRightPanelStore.getState().reorderSurface(activeThreadRef, surface.id, overSurfaceId);
    },
    [activeThreadRef],
  );
  const renameRightPanelSurface = useCallback(
    (surface: RightPanelSurface, title: string) => {
      if (!activeThreadRef) return;
      if (surface.kind !== "side-chat") {
        useRightPanelStore.getState().renameSurface(activeThreadRef, surface.id, title);
        return;
      }
      const trimmed = title.trim();
      if (trimmed.length === 0) {
        toastManager.add({
          type: "warning",
          title: "Chat title cannot be empty",
        });
        return;
      }
      const previousTitle = surface.title;
      if (trimmed === previousTitle && surface.customTitle === undefined) {
        return;
      }
      // Update the local tab immediately and persist to the server so remote
      // connected devices, overview panels, and agent tools stay in sync.
      useRightPanelStore.getState().renameSurface(activeThreadRef, surface.id, trimmed);
      void updateThreadMetadata({
        environmentId: activeThreadRef.environmentId,
        input: {
          threadId: ThreadId.make(surface.resourceId),
          title: trimmed,
        },
      }).then((result) => {
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          useRightPanelStore.getState().renameSurface(activeThreadRef, surface.id, previousTitle);
          const error = squashAtomCommandFailure(result);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to rename side chat",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
      });
    },
    [activeThreadRef, updateThreadMetadata],
  );
  const copyRightPanelFilePath = useCallback((relativePath: string) => {
    if (typeof window === "undefined" || !navigator.clipboard?.writeText) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Failed to copy path",
          description: "Clipboard API unavailable.",
        }),
      );
      return;
    }

    void navigator.clipboard.writeText(relativePath).then(
      () => {
        toastManager.add({
          type: "success",
          title: "Path copied",
          description: relativePath,
        });
      },
      (error) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to copy path",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      },
    );
  }, []);
  const copySideChatId = useCallback((threadId: string) => {
    if (typeof window === "undefined" || !navigator.clipboard?.writeText) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Failed to copy chat ID",
          description: "Clipboard API unavailable.",
        }),
      );
      return;
    }

    void navigator.clipboard.writeText(threadId).then(
      () => {
        toastManager.add({
          type: "success",
          title: "Chat ID copied",
          description: threadId,
        });
      },
      (error) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to copy chat ID",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      },
    );
  }, []);
  useEffect(
    () =>
      subscribePreviewAction((action) => {
        if (action === "toggle-panel") togglePreviewPanel();
      }),
    [togglePreviewPanel],
  );
  // Debounce *showing* the scroll-to-bottom pill so it doesn't flash during
  // thread switches. LegendList fires scroll events with isAtEnd=false while
  // initialScrollAtEnd is settling; hiding is always immediate.
  const showScrollDebouncer = useRef(
    new Debouncer(() => setShowScrollToBottom(true), { wait: 150 }),
  );
  const restoredTimelineScroll = useTimelineInitialScroll(
    timelineThreadScrollMemory,
    routeThreadKey,
  );
  const [timelineLiveFollowByThreadKey, setTimelineLiveFollowByThreadKey] = useState<
    Record<string, boolean>
  >({});
  const timelineLiveFollowEnabled =
    timelineLiveFollowByThreadKey[routeThreadKey] ?? restoredTimelineScroll?.followEnd ?? true;
  const setTimelineLiveFollowEnabled = useCallback(
    (enabled: boolean) => {
      setTimelineLiveFollowByThreadKey((existing) =>
        existing[routeThreadKey] === enabled
          ? existing
          : { ...existing, [routeThreadKey]: enabled },
      );
    },
    [routeThreadKey],
  );
  const timelineScrollModeRef = useRef<TimelineScrollMode>("following-end");
  const anchorUserScrollGenerationRef = useRef(0);
  const liveFollowUserScrollGenerationRef = useRef<number | null>(0);
  const timelineManualNavigationActiveRef = useRef(false);
  const timelineManualNavigationTowardEndRef = useRef(false);
  const cancelTimelineLiveFollowForUserNavigation = useCallback(
    (towardEnd = false) => {
      const alreadyOwnsViewport =
        timelineManualNavigationActiveRef.current &&
        timelineManualNavigationTowardEndRef.current === towardEnd;
      // Persist ownership only when the navigation direction changes.
      if (alreadyOwnsViewport) return;
      if (!timelineManualNavigationActiveRef.current) {
        anchorUserScrollGenerationRef.current += 1;
      }
      timelineManualNavigationActiveRef.current = true;
      timelineManualNavigationTowardEndRef.current = towardEnd;
      setTimelineLiveFollowEnabled(false);
      timelineScrollModeRef.current = "free-scrolling";
      liveFollowUserScrollGenerationRef.current = null;
      showScrollDebouncer.current.maybeExecute();
      const scrollOffset = legendListRef.current?.getState?.().scroll;
      if (typeof scrollOffset === "number" && Number.isFinite(scrollOffset)) {
        rememberTimelineThreadScroll(timelineThreadScrollMemory, routeThreadKey, {
          scrollOffset,
          followEnd: false,
        });
      }
    },
    [routeThreadKey, setTimelineLiveFollowEnabled],
  );
  // Live-follow stays active after send/thread-open until an actual list scroll
  // gesture opts out.
  const scrollToEnd = useCallback(
    (animated = false) => {
      isAtEndRef.current = true;
      timelineManualNavigationActiveRef.current = false;
      timelineManualNavigationTowardEndRef.current = false;
      setTimelineLiveFollowEnabled(true);
      timelineScrollModeRef.current = "following-end";
      liveFollowUserScrollGenerationRef.current = anchorUserScrollGenerationRef.current;
      showScrollDebouncer.current.cancel();
      setShowScrollToBottom(false);
      rememberTimelineThreadScroll(timelineThreadScrollMemory, routeThreadKey, {
        scrollOffset: 0,
        followEnd: true,
      });
      withTimelineScrollWriter("chatScrollToEnd", () => {
        void legendListRef.current?.scrollToEnd?.({ animated });
      });
    },
    [routeThreadKey, setTimelineLiveFollowEnabled],
  );
  const prepareTimelineForSend = useCallback(
    (messageId: MessageId) => {
      const plan = resolveTimelineSendScrollPlan({
        messageId,
      });
      timelineManualNavigationActiveRef.current = false;
      timelineManualNavigationTowardEndRef.current = false;
      timelineScrollModeRef.current = plan.mode;
      scrollToEnd(false);
    },
    [scrollToEnd],
  );

  const onIsAtEndChange = useCallback(
    (isAtEnd: boolean) => {
      const manualNavigationActive = timelineManualNavigationActiveRef.current;
      const shouldResumeLiveFollow = shouldResumeTimelineLiveFollow({
        isAtEnd,
        manualNavigationActive,
        manualNavigationTowardEnd: timelineManualNavigationTowardEndRef.current,
      });
      if (isAtEnd && !shouldResumeLiveFollow) {
        return;
      }
      if (
        !isAtEnd &&
        liveFollowUserScrollGenerationRef.current === anchorUserScrollGenerationRef.current
      ) {
        showScrollDebouncer.current.cancel();
        setShowScrollToBottom(false);
        return;
      }
      const isExplicitManualReturn = isAtEnd && manualNavigationActive && shouldResumeLiveFollow;
      if (isAtEndRef.current === isAtEnd && !isExplicitManualReturn) return;
      isAtEndRef.current = isAtEnd;
      if (isAtEnd) {
        timelineManualNavigationActiveRef.current = false;
        timelineManualNavigationTowardEndRef.current = false;
        setTimelineLiveFollowEnabled(true);
        timelineScrollModeRef.current = "following-end";
        liveFollowUserScrollGenerationRef.current = anchorUserScrollGenerationRef.current;
        showScrollDebouncer.current.cancel();
        setShowScrollToBottom(false);
        rememberTimelineThreadScroll(timelineThreadScrollMemory, routeThreadKey, {
          scrollOffset: 0,
          followEnd: true,
        });
      } else {
        setTimelineLiveFollowEnabled(false);
        timelineScrollModeRef.current = "free-scrolling";
        liveFollowUserScrollGenerationRef.current = null;
        const scrollOffset = legendListRef.current?.getState?.().scroll;
        if (typeof scrollOffset === "number" && Number.isFinite(scrollOffset)) {
          rememberTimelineThreadScroll(timelineThreadScrollMemory, routeThreadKey, {
            scrollOffset,
            followEnd: false,
          });
        }
        showScrollDebouncer.current.maybeExecute();
      }
    },
    [routeThreadKey, setTimelineLiveFollowEnabled],
  );
  const onTimelineScrollStateChange = useCallback(
    ({
      scrollOffset,
      isAtEnd,
    }: {
      readonly scrollOffset: number;
      readonly isAtEnd: boolean | undefined;
    }) => {
      rememberTimelineThreadScroll(timelineThreadScrollMemory, routeThreadKey, {
        scrollOffset,
        followEnd: resolveTimelineScrollSnapshotFollowEnd({
          isAtEnd,
          scrollMode: timelineScrollModeRef.current,
        }),
      });
    },
    [routeThreadKey],
  );

  useLayoutEffect(() => {
    const threadKey = routeThreadKey;
    const restored = timelineThreadScrollMemory.get(threadKey) ?? null;
    const shouldFollowEnd = restored?.followEnd ?? true;
    isAtEndRef.current = shouldFollowEnd;
    setTimelineLiveFollowEnabled(shouldFollowEnd);
    timelineScrollModeRef.current = shouldFollowEnd ? "following-end" : "free-scrolling";
    liveFollowUserScrollGenerationRef.current = shouldFollowEnd
      ? anchorUserScrollGenerationRef.current
      : null;
    timelineManualNavigationActiveRef.current = !shouldFollowEnd;
    timelineManualNavigationTowardEndRef.current = false;
    showScrollDebouncer.current.cancel();
    setShowScrollToBottom(!shouldFollowEnd);

    return () => {
      showScrollDebouncer.current.cancel();
    };
  }, [routeThreadKey, setTimelineLiveFollowEnabled]);

  useEffect(() => {
    setPullRequestDialogState(null);
    if (planSidebarOpenOnNextThreadRef.current) {
      planSidebarOpenOnNextThreadRef.current = false;
      if (activeThreadRef) {
        useRightPanelStore.getState().open(activeThreadRef, "plan");
      }
    }
    planSidebarDismissedForTurnRef.current = null;
    // activeThreadRef resets transitively with the active thread.
  }, [activeThread?.id]);

  // Auto-open the plan sidebar when task steps arrive for the current turn.
  // Don't auto-open for tasks carried over from a previous turn (the user can open manually).
  useEffect(() => {
    if (!autoOpenPlanSidebar) return;
    if (!taskList) return;
    if (planSidebarOpen) return;
    const latestTurnId = activeLatestTurn?.turnId ?? null;
    if (latestTurnId && taskList.turnId !== latestTurnId) return;
    const turnKey = taskList.turnId ?? panelProposedPlan?.plan.turnId ?? "__dismissed__";
    if (planSidebarDismissedForTurnRef.current === turnKey) return;
    if (activeThreadRef) {
      useRightPanelStore.getState().open(activeThreadRef, "plan");
    }
  }, [
    taskList,
    activeLatestTurn?.turnId,
    activeThreadRef,
    autoOpenPlanSidebar,
    planSidebarOpen,
    panelProposedPlan?.plan.turnId,
  ]);

  useEffect(() => {
    setIsRevertingCheckpoint(false);
  }, [activeThread?.id]);

  useEffect(() => {
    if (
      !shouldAutoFocusComposerOnThreadOpen({
        hasThread: Boolean(activeThread?.id),
        terminalSurfaceActive: terminalMainSurfaceActive,
        previewFocused: isPreviewFocused(),
        usesOnScreenKeyboard,
      })
    ) {
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      focusComposer();
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [activeThread?.id, focusComposer, terminalMainSurfaceActive, usesOnScreenKeyboard]);

  useEffect(() => {
    if (!activeThread?.id) return;
    if (activeThread.messages.length === 0) {
      return;
    }
    const serverIds = new Set(activeThread.messages.map((message) => message.id));
    const removedMessages = optimisticUserMessages.filter((message) => serverIds.has(message.id));
    if (removedMessages.length === 0) {
      return;
    }
    const timer = window.setTimeout(() => {
      setOptimisticUserMessages((existing) =>
        existing.filter((message) => !serverIds.has(message.id)),
      );
    }, 0);
    for (const removedMessage of removedMessages) {
      const previewUrls = collectUserMessageBlobPreviewUrls(removedMessage);
      if (previewUrls.length > 0) {
        handoffAttachmentPreviews(removedMessage.id, previewUrls);
        continue;
      }
      revokeUserMessagePreviewUrls(removedMessage);
    }
    return () => {
      window.clearTimeout(timer);
    };
  }, [activeThread?.id, activeThread?.messages, handoffAttachmentPreviews, optimisticUserMessages]);

  useEffect(() => {
    composerSendScopeRef.current += 1;
    sendInFlightRef.current = false;
    setOptimisticUserMessages((existing) => {
      for (const message of existing) {
        revokeUserMessagePreviewUrls(message);
      }
      return [];
    });
    resetLocalDispatch();
    chatAuxDialogsRef.current?.closeExpandedImage();
  }, [activeThreadKey, draftId, resetLocalDispatch, threadId]);

  const activeWorktreePath = activeThread?.worktreePath ?? null;
  const derivedEnvMode: DraftThreadEnvMode = resolveEffectiveEnvMode({
    activeWorktreePath,
    hasServerThread: isServerThread,
    draftThreadEnvMode: isLocalDraftThread ? draftThread?.envMode : undefined,
  });
  const canOverrideServerThreadEnvMode = Boolean(
    isServerThread &&
    activeThread &&
    activeThread.messages.length === 0 &&
    activeThread.worktreePath === null &&
    !envLocked,
  );
  const envMode: DraftThreadEnvMode = canOverrideServerThreadEnvMode
    ? (pendingServerThreadEnvMode ?? draftThread?.envMode ?? derivedEnvMode)
    : derivedEnvMode;
  const activeThreadBranch =
    canOverrideServerThreadEnvMode && pendingServerThreadBranch !== undefined
      ? pendingServerThreadBranch
      : (activeThread?.branch ?? null);
  const startFromOrigin = isLocalDraftThread
    ? (draftThread?.startFromOrigin ?? false)
    : canOverrideServerThreadEnvMode
      ? (pendingServerThreadStartFromOriginByThreadId[activeThread?.id ?? ""] ??
        primaryServerSettings.newWorktreesStartFromOrigin)
      : false;
  const sendEnvMode = resolveSendEnvMode({
    requestedEnvMode: envMode,
    isGitRepo,
  });
  const localCheckoutBranchMismatch = useMemo(
    () =>
      isServerThread
        ? resolveLocalCheckoutBranchMismatch({
            effectiveEnvMode: envMode,
            activeWorktreePath,
            activeThreadBranch,
            currentGitBranch: gitStatusQuery.data?.refName ?? null,
          })
        : null,
    [activeThreadBranch, activeWorktreePath, envMode, gitStatusQuery.data?.refName, isServerThread],
  );
  const openBranchRestoreConfirm = useCallback(() => {
    chatAuxDialogsRef.current?.openBranchRestoreConfirm();
  }, []);
  const { composerBannerItems, handleSwitchCheckoutToThread } = useChatParkedAndBranchBanners({
    environmentId,
    activeThread,
    serverThread,
    activeThreadRef,
    activeThreadKey,
    activeProjectCwd,
    isServerThread,
    composerDraftTarget,
    supportsSettlement: serverConfig?.environment.capabilities.threadSettlement === true,
    supportsSnooze: serverConfig?.environment.capabilities.threadSnooze === true,
    gitStatusData: gitStatusQuery.data,
    refreshGitStatus: gitStatusQuery.refresh,
    localCheckoutBranchMismatch,
    systemComposerBannerItems,
    openBranchRestoreConfirm,
    scheduleComposerFocus,
    updateThreadMetadata,
  });

  useEffect(() => {
    setPendingServerThreadEnvMode(null);
    setPendingServerThreadBranch(undefined);
  }, [activeThread?.id]);

  useEffect(() => {
    if (canOverrideServerThreadEnvMode) {
      return;
    }
    setPendingServerThreadEnvMode(null);
    setPendingServerThreadBranch(undefined);
  }, [canOverrideServerThreadEnvMode]);

  useEffect(() => {
    if (!activeThreadId) {
      setTerminalUiLaunchContext(null);
      return;
    }
    setTerminalUiLaunchContext((current) => {
      if (!current) return current;
      if (current.threadId === activeThreadId) return current;
      return null;
    });
  }, [activeThreadId]);

  useEffect(() => {
    if (!activeThreadId || !activeProjectCwd) {
      return;
    }
    setTerminalUiLaunchContext((current) => {
      if (!current || current.threadId !== activeThreadId) {
        return current;
      }
      const settledCwd = projectScriptCwd({
        project: { cwd: activeProjectCwd },
        worktreePath: activeThreadWorktreePath,
      });
      if (
        settledCwd === current.cwd &&
        (activeThreadWorktreePath ?? null) === current.worktreePath
      ) {
        return null;
      }
      return current;
    });
  }, [activeProjectCwd, activeThreadId, activeThreadWorktreePath]);

  const rightPanelTerminalOpen = visibleRightPanelOpen && visibleRightPanelTerminalSurface !== null;
  useEffect(() => {
    if (terminalMainSurfaceActive || rightPanelTerminalOpen) {
      return;
    }
    setTerminalUiLaunchContext((current) =>
      current?.threadId === activeThreadId ? null : current,
    );
  }, [activeThreadId, rightPanelTerminalOpen, terminalMainSurfaceActive]);

  useEffect(() => {
    if (!activeThreadKey) return;
    const previous = terminalUiOpenByThreadRef.current[activeThreadKey] ?? false;
    const current = terminalMainSurfaceActive;

    if (!previous && current) {
      terminalUiOpenByThreadRef.current[activeThreadKey] = current;
      setTerminalFocusRequestId((value) => value + 1);
      return;
    } else if (previous && !current) {
      terminalUiOpenByThreadRef.current[activeThreadKey] = current;
      const frame = window.requestAnimationFrame(() => {
        focusComposer();
      });
      return () => {
        window.cancelAnimationFrame(frame);
      };
    }

    terminalUiOpenByThreadRef.current[activeThreadKey] = current;
  }, [activeThreadKey, focusComposer, terminalMainSurfaceActive]);

  useEffect(() => {
    const handler = (event: globalThis.KeyboardEvent) => {
      if (
        embeddedSideChat &&
        (!document.activeElement || !chatViewRootRef.current?.contains(document.activeElement))
      ) {
        return;
      }
      if (!activeThreadId || isCommandPaletteOpen()) {
        return;
      }
      const terminalFocusOwner = getTerminalFocusOwner();
      if (event.defaultPrevented && terminalFocusOwner === null) {
        return;
      }
      const shortcutContext = {
        terminalFocus: terminalFocusOwner !== null,
        terminalOpen: terminalMainSurfaceActive,
        modelPickerOpen: composerRef.current?.isModelPickerOpen() ?? false,
      };

      if (
        !shortcutContext.terminalFocus &&
        !shortcutContext.modelPickerOpen &&
        shouldTypeToFocusComposer(event)
      ) {
        if (composerRef.current?.insertTextAtEnd(event.key)) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
      }

      const command = resolveShortcutCommand(event, keybindings, {
        context: shortcutContext,
      });
      if (!command) return;

      if (command === "terminal.toggle") {
        event.preventDefault();
        event.stopPropagation();
        if (agentSurfaces) {
          if (rightPanelOpen && visibleSecondaryRightPanelSurface?.kind === "terminal") {
            closeRightPanelSplit();
          } else if (rightPanelOpen && activeRightPanelSurface?.kind === "terminal") {
            closePreviewPanel();
          } else {
            const terminal = rightPanelState.surfaces.find(
              (surface) => surface.kind === "terminal",
            );
            if (terminal) activateRightPanelSurface(terminal);
            else addTerminalSurface();
          }
          return;
        }
        handleMainSurfaceChange(terminalMainSurfaceActive ? "chat" : "terminal");
        return;
      }

      if (command === "rightPanel.toggle") {
        event.preventDefault();
        event.stopPropagation();
        if (!terminalMainSurfaceActive) {
          toggleRightPanel();
        }
        return;
      }

      if (command === "rightPanel.toggleSplit") {
        event.preventDefault();
        event.stopPropagation();
        if (visibleRightPanelOpen && !shouldUsePlanSidebarSheet) {
          toggleRightPanelSplit();
        }
        return;
      }

      if (command === "terminal.split") {
        event.preventDefault();
        event.stopPropagation();
        if (terminalFocusOwner === "right-panel" || agentSurfaces) {
          // The panel is one terminal per tab, so there is nothing to split
          // into: the shortcut opens another terminal instead of dying quietly.
          // The terminals view below still splits.
          addTerminalSurface();
          return;
        }
        showTerminalSurface();
        splitTerminal();
        return;
      }

      if (command === "terminal.splitVertical") {
        event.preventDefault();
        event.stopPropagation();
        if (terminalFocusOwner === "right-panel" || agentSurfaces) {
          addTerminalSurface();
          return;
        }
        showTerminalSurface();
        splitTerminal("vertical");
        return;
      }

      if (command === "terminal.close") {
        event.preventDefault();
        event.stopPropagation();
        if (terminalFocusOwner === "right-panel" && visibleRightPanelTerminalSurface) {
          closePanelTerminal(visibleRightPanelTerminalSurface.activeTerminalId);
          return;
        }
        if (!terminalMainSurfaceActive) return;
        closeTerminal(terminalUiState.activeTerminalId);
        return;
      }

      if (command === "terminal.new") {
        event.preventDefault();
        event.stopPropagation();
        if (terminalFocusOwner === "right-panel" || agentSurfaces) {
          addTerminalSurface();
          return;
        }
        showTerminalSurface();
        createNewTerminal();
        return;
      }

      if (command === "diff.toggle") {
        event.preventDefault();
        event.stopPropagation();
        onToggleDiff();
        return;
      }

      if (command === "modelPicker.toggle") {
        event.preventDefault();
        event.stopPropagation();
        composerRef.current?.toggleModelPicker();
        return;
      }

      const scriptId = projectScriptIdFromCommand(command);
      if (!scriptId || !activeProject) return;
      const script = visibleProjectScripts.find((entry) => entry.id === scriptId);
      if (!script) return;
      event.preventDefault();
      event.stopPropagation();
      void runProjectScript(script);
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [
    activeProject,
    visibleProjectScripts,
    activeRightPanelSurface,
    activateRightPanelSurface,
    agentSurfaces,
    rightPanelOpen,
    rightPanelState.surfaces,
    closePreviewPanel,
    addTerminalSurface,
    terminalUiState.activeTerminalId,
    activeThreadId,
    closeTerminal,
    closePanelTerminal,
    createNewTerminal,
    handleMainSurfaceChange,
    showTerminalSurface,
    runProjectScript,
    splitTerminal,
    keybindings,
    onToggleDiff,
    toggleRightPanel,
    toggleRightPanelSplit,
    closeRightPanelSplit,
    visibleRightPanelOpen,
    shouldUsePlanSidebarSheet,
    visibleSecondaryRightPanelSurface,
    visibleRightPanelTerminalSurface,
    terminalMainSurfaceActive,
    composerRef,
    embeddedSideChat,
  ]);

  // Paste-to-focus: the resting composer blurs on a click into the timeline,
  // so a paste that follows has no editable target and would be dropped.
  // Route it to the composer like a typed key, which also expands it.
  useEffect(() => {
    const handler = (event: ClipboardEvent) => {
      if (!activeThreadId || isCommandPaletteOpen()) return;
      if (getTerminalFocusOwner() !== null) return;
      if (composerRef.current?.isModelPickerOpen()) return;
      const text = pasteTextToFocusComposer(event);
      if (text === null) return;
      if (composerRef.current?.insertTextAtEnd(text)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener("paste", handler, true);
    return () => window.removeEventListener("paste", handler, true);
  }, [activeThreadId, composerRef]);

  const onRevertToTurnCount = useCallback(
    async (turnCount: number) => {
      const localApi = readLocalApi();
      if (!localApi || !activeThread || isRevertingCheckpoint) return;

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
      activeThread,
      activeEnvironmentUnavailable,
      activeEnvironmentUnavailableLabel,
      environmentId,
      isConnecting,
      isRevertingCheckpoint,
      isSendBusy,
      phase,
      revertThreadCheckpoint,
      setThreadError,
    ],
  );

  const promoteNextQueuedGrokMessage = useCallback(async () => {
    if (!activeThread || !activeThreadKey) return false;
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
  }, [activeThread, activeThreadKey, environmentId, promoteQueuedThreadTurns, setThreadError]);

  const promoteQueuedMessagesNow = useCallback(async () => {
    if (!activeThread || !activeThreadKey || !hasQueuedGrokMessages) return false;
    setQueuedGrokDrainActive(true);
    return promoteNextQueuedGrokMessage();
  }, [activeThread, activeThreadKey, hasQueuedGrokMessages, promoteNextQueuedGrokMessage]);

  useEffect(() => {
    awaitingQueuedDeliveryIdsRef.current = awaitingQueuedDeliveryIdsRef.current.filter(
      (messageId) => !deliveredMessageIds.has(messageId),
    );
    if (!hasQueuedGrokMessages && awaitingQueuedDeliveryIdsRef.current.length === 0) {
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
    activeThreadKey,
    deliveredMessageIds,
    hasQueuedGrokMessages,
    promoteNextQueuedGrokMessage,
    queuedGrokDrainActive,
    queuedGrokMessageIds,
    queuedMessagePromotionInFlight,
  ]);

  const canResumeTogether = serverConfig?.environment.capabilities.pausedThreadBulkResume === true;
  const {
    pendingUsageLockedSwitch,
    setPendingUsageLockedSwitch,
    describeModelSelectionName,
    findUsageLockedSwitchCandidates,
    resumeOthersBehindThisChat,
    resumeUsageLockedChoices,
  } = useChatUsageLockedBulkResume({
    environmentId,
    activeThreadKey,
    activeServerThread,
    providerStatuses,
    setComposerDraftModelSelection,
  });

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
    // Bare `/noslop` opens the configuration UI; `/noslop <fields>` expands directly.
    const noSlopFields =
      promptOverride === undefined ? parseNoSlopSlashCommand(slashCommandPrompt) : null;
    if (noSlopFields === "") {
      composerRef.current?.openNoSlopDialog();
      return;
    }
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
              : noSlopFields !== null
                ? noSlopRequestMessage(noSlopFields)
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
        const attachments = await prepareComposerAttachmentsForSend(images);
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
    let interruptedTaskTitles: ReadonlyArray<string> = [];
    if (sendInterruption !== null) {
      if (
        !(await confirmInApp(describeSendOverRunningTasks(runningBackgroundTasks.length), {
          confirmLabel: "Send anyway",
        }))
      )
        return;
      interruptedTaskTitles = runningBackgroundTasks.map(
        (task) => task.title || task.taskType || "Background task",
      );
      for (const task of runningBackgroundTasks) onStopProviderTask(task.taskId);
    }

    sendInFlightRef.current = true;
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
    const turnAttachmentsPromise = prepareComposerAttachmentsForSend(composerImagesSnapshot);
    prepareTimelineForSend(messageIdForSend);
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
      if (!activeThread || !isServerThread) return false;
      const draftTarget = target ?? composerDraftTarget;
      const draftStore = useComposerDraftStore.getState();
      const draft = draftStore.getComposerDraft(draftTarget);
      const prompt = draft?.prompt?.trim() || transcript.trim();
      if (prompt.length === 0) return false;
      // Screenshots the user dropped in the composer belong to this message. The
      // away-send used to post the transcript with `attachments: []`, silently
      // leaving them behind in the draft.
      const draftImages = [...(draft?.images ?? [])];
      const threadIdForSend =
        typeof draftTarget === "string" ? activeThread.id : draftTarget.threadId;
      const createdAt = new Date().toISOString();
      const modelSelection = activeThread.modelSelection;
      const interruption =
        threadIdForSend === activeThread.id
          ? backgroundInterruptionFor(modelSelection, prompt)
          : null;
      const messageId = MessageId.make(
        interruption ? backgroundHeldMessageId(newMessageId(), interruption) : newMessageId(),
      );
      const runtimeModeForSend = activeThread.runtimeMode;
      const interactionModeForSend = activeThread.interactionMode;
      if (readyVoiceTranscriptionTask) {
        dismissVoiceTranscriptionResult(readyVoiceTranscriptionTask.id);
      }
      void prepareComposerAttachmentsForSend(draftImages)
        // A screenshot that will not encode must not cost the user their words.
        .catch(() => [] as ReadonlyArray<never>)
        .then((attachments) =>
          startThreadTurn({
            environmentId,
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
  }, [activeThreadKey, threadCatchingUp, isConnecting, isSendBusy]);

  const sendAutomatedConversationTurn = useCallback(
    async (
      text: string,
      options?: {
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
      if (!sendCtx || (!sendCtx.providerAvailable && options?.modelSelection === undefined)) {
        throw new Error("The active provider is unavailable.");
      }

      const createdAt = new Date().toISOString();
      const messageText =
        options?.rawProviderCommand || options?.preserveExactText
          ? text
          : formatOutgoingPrompt({
              provider: sendCtx.selectedProvider,
              model: sendCtx.selectedModel,
              models: sendCtx.selectedProviderModels,
              effort: sendCtx.selectedPromptEffort,
              text,
            });
      const modelSelection = options?.modelSelection ?? sendCtx.selectedModelSelection;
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
          ...(options?.sourceProposedPlanId === undefined
            ? {}
            : {
                sourceProposedPlan: {
                  threadId: activeThread.id,
                  planId: options.sourceProposedPlanId,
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
      appliedInteractionMode,
      beginLocalDispatch,
      environmentId,
      interactionMode,
      isServerThread,
      prepareTimelineForSend,
      resetLocalDispatch,
      runtimeMode,
      setThreadError,
      startThreadTurn,
      backgroundInterruptionFor,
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
      describeModelSelectionName,
      findUsageLockedSwitchCandidates,
      isApplyingComposerSettings,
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
      activeThread,
      activeEnvironmentUnavailable,
      isWorking,
      resumableAssistantMessageId,
      resumableRuntimeErrorActivityId,
      resumableSessionFailure,
      sendAutomatedConversationTurn,
      setThreadError,
    ],
  );

  const {
    threadPause,
    pausedInstanceId,
    pausedModel,
    pausedProviderIsClaude,
    onResumePausedClicked,
    switchPausedThreadModel,
    switchPausedThreadAccount,
  } = useChatPausedThreadCard({
    environmentId,
    routeThreadKey,
    isServerThread,
    activeThread,
    activeServerThread,
    composerDraftTarget,
    threadActivities,
    providerStatuses,
    settings,
    canResumeTogether,
    resumableSessionFailure,
    activeProviderAuthenticationPaused,
    dismissedServerError: dismissedServerErrorsByThreadKey[routeThreadKey] ?? null,
    unsentMessageId: unsentMessage?.messageId ?? null,
    composerRef,
    requestProviderAccountSwitch,
    onResumeIncompleteTurn,
    sendUnsentMessageAgain,
    updateThreadMetadata,
    setComposerDraftModelSelection,
    setPendingUsageLockedSwitch,
    describeModelSelectionName,
    findUsageLockedSwitchCandidates,
    resumeOthersBehindThisChat,
  });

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
    contextCompactionActivityCount,
    isWorking,
    latestTurnSettled,
    sendAutomatedConversationTurn,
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

  const navigateToThread = useCallback(
    (params: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId }) =>
      navigate({
        to: "/$environmentId/$threadId",
        params,
      }),
    [navigate],
  );
  const { onImplementProposedPlan, onImplementPlanInNewThread, onImplementTimelinePlan } =
    useChatPlanActions({
      environmentId,
      activeThread,
      activeThreadRef,
      activeThreadKey,
      activeThreadKeyRef,
      activeThreadBranch,
      activeProject,
      activeProposedPlan,
      isServerThread,
      isSendBusy,
      isConnecting,
      activeEnvironmentUnavailable,
      runtimeMode,
      interactionMode,
      autoOpenPlanSidebar,
      chatViewMountedRef,
      composerSendScopeRef,
      sendInFlightRef,
      composerRef,
      planSidebarDismissedForTurnRef,
      planSidebarOpenOnNextThreadRef,
      beginLocalDispatch,
      resetLocalDispatch,
      setThreadError,
      prepareTimelineForSend,
      setOptimisticUserMessages,
      setComposerDraftInteractionMode,
      startThreadTurn,
      createThread,
      deleteThread,
      navigateToThread,
    });

  const updateEnvironmentSettings = useUpdateEnvironmentSettings(environmentId);
  const [addedClaudeAccountId, setAddedClaudeAccountId] = useState<ProviderInstanceId | null>(null);
  const addClaudeAccount = useCallback(() => {
    if (addedClaudeAccountId !== null) return;
    const { instanceId, config } = nextClaudeAccountInstance([
      ...Object.keys(settings.providerInstances ?? {}),
      ...providerStatuses.map((provider) => provider.instanceId),
    ]);
    updateEnvironmentSettings({
      providerInstances: { ...settings.providerInstances, [instanceId]: config },
    });
    setAddedClaudeAccountId(instanceId);
  }, [
    addedClaudeAccountId,
    providerStatuses,
    settings.providerInstances,
    updateEnvironmentSettings,
  ]);
  // Login needs the server to have built the new instance first.
  useEffect(() => {
    if (
      addedClaudeAccountId === null ||
      !providerStatuses.some((provider) => provider.instanceId === addedClaudeAccountId)
    ) {
      return;
    }
    setAddedClaudeAccountId(null);
    newClaudeAccountLoginRef.current = addedClaudeAccountId;
    void beginProviderAccountSwitch(addedClaudeAccountId);
  }, [addedClaudeAccountId, beginProviderAccountSwitch, providerStatuses]);

  const removeClaudeAccount = useCallback(
    (instanceId: ProviderInstanceId) => {
      if (instanceId === "claudeAgent" || !settings.providerInstances?.[instanceId]) return;
      const { [instanceId]: _removed, ...rest } = settings.providerInstances;
      updateEnvironmentSettings({ providerInstances: rest });
    },
    [settings.providerInstances, updateEnvironmentSettings],
  );
  const manageProviderAccounts = useCallback(() => {
    void navigate({ to: "/settings/providers" });
  }, [navigate]);

  const onProviderModelSelect = useCallback(
    (instanceId: ProviderInstanceId, model: string) => {
      if (!activeThread) return;
      // Look up the configured instance so model normalization and custom
      // model lookup stay scoped to that exact instance. Unknown instance ids
      // are rejected by returning early; the server remains authoritative too.
      const entry = providerStatuses.find((snapshot) => snapshot.instanceId === instanceId);
      const resolvedDriverKind = entry?.driver ?? null;
      if (
        lockedProvider !== null &&
        resolvedDriverKind !== null &&
        resolvedDriverKind !== lockedProvider
      ) {
        scheduleComposerFocus();
        return;
      }
      if (lockedProvider !== null && activeThread.session?.providerInstanceId) {
        const currentEntry = providerStatuses.find(
          (snapshot) => snapshot.instanceId === activeThread.session?.providerInstanceId,
        );
        if (
          currentEntry?.continuation?.groupKey &&
          entry?.continuation?.groupKey &&
          currentEntry.continuation.groupKey !== entry.continuation.groupKey
        ) {
          scheduleComposerFocus();
          return;
        }
      }
      const resolvedModel = resolveAppModelSelectionForInstance(
        instanceId,
        settings,
        providerStatuses,
        model,
      );
      if (!resolvedModel) {
        scheduleComposerFocus();
        return;
      }
      const currentSelection =
        composerRef.current?.getSendContext().selectedModelSelection ?? activeThread.modelSelection;
      const savedSelection = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)
        ?.modelSelectionByProvider[instanceId];
      const nextModelSelection = selectAppModelWithHighEffort(
        currentSelection,
        {
          instanceId,
          model: resolvedModel,
          ...(savedSelection?.options
            ? { options: savedSelection.options }
            : currentSelection.instanceId === instanceId && currentSelection.options
              ? { options: currentSelection.options }
              : {}),
        },
        providerStatuses,
      );
      const modelChanged =
        activeThread.modelSelection.instanceId !== nextModelSelection.instanceId ||
        activeThread.modelSelection.model !== nextModelSelection.model;
      if (modelChanged && providerTasks.length > 0) {
        // These rows belong to the provider state we are leaving. The task
        // dismissal store revives any genuinely live task as soon as it emits
        // an event newer than this dismissal, while a dead runtime ghost stays
        // gone instead of repopulating every time the user switches models.
        dismissProviderTasks(providerTasks.map((task) => task.taskId));
      }
      setComposerDraftModelSelection(composerDraftTarget, nextModelSelection, {
        replaceOptions: true,
      });
      // Keep the pick in the composer until Apply, Send, or Resume persists
      // it. Saving metadata here hid Apply before the running agent switched.
      if (persistComposerModelDefaults) {
        setStickyComposerModelSelection(nextModelSelection);
      }
      scheduleComposerFocus();
    },
    [
      activeThread,
      composerDraftTarget,
      dismissProviderTasks,
      persistComposerModelDefaults,
      providerTasks,
      lockedProvider,
      scheduleComposerFocus,
      setComposerDraftModelSelection,
      setStickyComposerModelSelection,
      providerStatuses,
      settings,
    ],
  );

  /**
   * Claude's account list for the paused card and the usage card: the same
   * panel the composer's account button opens, with that place's own way of
   * using the picked account.
   */
  const renderClaudeAccounts = useCallback(
    (options: {
      readonly activeInstanceId: ProviderInstanceId | null;
      readonly activeModel: string | null;
      readonly onUseAccount: (instanceId: ProviderInstanceId, model: string) => void;
      readonly onSwitchUser: (instanceId: ProviderInstanceId) => void;
      readonly close: () => void;
    }) => (
      <ClaudeAccountsPanel
        providers={providerStatuses}
        activeInstanceId={options.activeInstanceId}
        activeSwitch={providerAccountSwitch}
        environmentId={environmentId}
        {...(options.activeModel ? { activeModel: options.activeModel } : {})}
        onUseAccount={options.onUseAccount}
        onSwitchUser={options.onSwitchUser}
        onSignInAccount={(instanceId) => void beginProviderAccountSwitch(instanceId)}
        onAddAccount={addClaudeAccount}
        onRemoveAccount={removeClaudeAccount}
        onManageAccounts={manageProviderAccounts}
        onShowAccountSwitch={showProviderAccountSwitch}
        close={options.close}
      />
    ),
    [
      addClaudeAccount,
      beginProviderAccountSwitch,
      environmentId,
      manageProviderAccounts,
      providerAccountSwitch,
      providerStatuses,
      removeClaudeAccount,
      showProviderAccountSwitch,
    ],
  );
  const renderUsageClaudeAccounts = useCallback(
    (_provider: ServerProvider, close: () => void) =>
      renderClaudeAccounts({
        activeInstanceId: providerUsageModelSelection?.instanceId ?? null,
        activeModel: providerUsageModelSelection?.model ?? null,
        onUseAccount: onProviderModelSelect,
        onSwitchUser: requestProviderAccountSwitch,
        close,
      }),
    [
      onProviderModelSelect,
      providerUsageModelSelection,
      renderClaudeAccounts,
      requestProviderAccountSwitch,
    ],
  );
  // The first sign-in of an account added from the composer decides what
  // happens to it: signed in, this chat uses it; cancelled, it was never
  // wanted and leaves the list. A failure keeps it so "Try again" still works.
  useEffect(() => {
    const instanceId = newClaudeAccountLoginRef.current;
    if (instanceId === null || providerAccountSwitch?.instanceId !== instanceId) return;
    if (providerAccountSwitch.status === "cancelled") {
      newClaudeAccountLoginRef.current = null;
      removeClaudeAccount(instanceId);
      // Its panel would only describe a login that no longer exists.
      clearProviderAccountSwitchState(providerAccountSwitch.id);
      return;
    }
    if (providerAccountSwitch.status !== "succeeded") return;
    const account = providerStatuses.find((provider) => provider.instanceId === instanceId);
    if (account === undefined || account.models.length === 0) return;
    newClaudeAccountLoginRef.current = null;
    const wanted = providerUsageModelSelection?.model;
    const model =
      account.models.find((candidate) => candidate.slug === wanted)?.slug ??
      account.models.find((candidate) => candidate.isDefault === true)?.slug ??
      account.models[0]?.slug;
    if (model !== undefined) onProviderModelSelect(instanceId, model);
  }, [
    clearProviderAccountSwitchState,
    onProviderModelSelect,
    providerAccountSwitch,
    providerStatuses,
    providerUsageModelSelection?.model,
    removeClaudeAccount,
  ]);

  // Assisted "Initialize Git" is raised from the chat header, which cannot send
  // a turn itself. It queues the prompt plus the provider the user picked; this
  // applies that provider, then sends once the composer reports it as active.
  // Two passes are required — the send reads the composer's live context, which
  // still holds the previous selection during the render that changes it.
  const gitInitRequest = useGitInitRequestStore((state) => state.request);
  const clearGitInitRequest = useGitInitRequestStore((state) => state.clearRequest);
  useEffect(() => {
    if (gitInitRequest === null) return;
    if (!activeThread || !isServerThread) return;

    const sendCtx = composerRef.current?.getSendContext();
    if (
      !isGitInitRequestReady({
        request: gitInitRequest,
        activeInstanceId: sendCtx?.selectedModelSelection?.instanceId ?? null,
        activeModel: sendCtx?.selectedModelSelection?.model ?? null,
      })
    ) {
      onProviderModelSelect(gitInitRequest.instanceId, gitInitRequest.model);
      return;
    }
    if (sendInFlightRef.current || isSendBusy) return;

    const prompt = gitInitRequest.prompt;
    clearGitInitRequest();
    void sendAutomatedConversationTurn(prompt, { preserveExactText: true }).catch(
      (error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not start repository setup",
            description: error instanceof Error ? error.message : "The turn could not be started.",
          }),
        );
      },
    );
  }, [
    activeThread,
    clearGitInitRequest,
    gitInitRequest,
    isSendBusy,
    isServerThread,
    onProviderModelSelect,
    sendAutomatedConversationTurn,
  ]);

  const onEnvModeChange = useCallback(
    (mode: DraftThreadEnvMode) => {
      if (canOverrideServerThreadEnvMode) {
        setPendingServerThreadEnvMode(mode);
        scheduleComposerFocus();
        return;
      }
      if (isLocalDraftThread) {
        setDraftThreadContext(composerDraftTarget, {
          envMode: mode,
          startFromOrigin: resolveNewDraftStartFromOrigin({
            envMode: mode,
            newWorktreesStartFromOrigin: primaryServerSettings.newWorktreesStartFromOrigin,
          }),
          ...(mode === "worktree" && draftThread?.worktreePath ? { worktreePath: null } : {}),
        });
      }
      scheduleComposerFocus();
    },
    [
      canOverrideServerThreadEnvMode,
      composerDraftTarget,
      draftThread?.worktreePath,
      isLocalDraftThread,
      primaryServerSettings.newWorktreesStartFromOrigin,
      setPendingServerThreadEnvMode,
      scheduleComposerFocus,
      setDraftThreadContext,
    ],
  );

  const onStartFromOriginChange = (nextStartFromOrigin: boolean) => {
    if (canOverrideServerThreadEnvMode && activeThread) {
      setPendingServerThreadStartFromOriginByThreadId((current) =>
        current[activeThread.id] === nextStartFromOrigin
          ? current
          : { ...current, [activeThread.id]: nextStartFromOrigin },
      );
      return;
    }
    if (isLocalDraftThread) {
      setDraftThreadContext(composerDraftTarget, {
        startFromOrigin: nextStartFromOrigin,
      });
    }
  };

  useLayoutEffect(() => {
    currentImageDraftTarget.current = composerDraftTarget;
  }, [composerDraftTarget]);
  const onExpandTimelineImage = useCallback((preview: ExpandedImagePreview) => {
    expandedImageDraftTarget.current = currentImageDraftTarget.current;
    chatAuxDialogsRef.current?.openExpandedImage(preview);
  }, []);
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
    [],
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
  const onDeleteMessage = useCallback((messageId: MessageId) => {
    chatAuxDialogsRef.current?.openDeleteMessage(messageId);
  }, []);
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

  const {
    activeShipItCta,
    shipItRocketLaunch,
    dismissShipItCta,
    onConfirmShipIt,
    handleShipItRocketComplete,
  } = useChatShipIt({
    environmentId,
    activeThread,
    activeThreadKey,
    activeThreadKeyRef,
    isServerThread,
    threadSyncPhase,
    threadActivities,
    recoveredSendMessages,
    activeProviderAuthenticationPaused,
    isSendBusy,
    isConnecting,
    activeEnvironmentUnavailable,
    canQueueLocalMessage,
    runtimeMode,
    interactionMode,
    sendInFlightRef,
    composerRef,
    backgroundInterruptionFor,
    prepareTimelineForSend,
    setThreadError,
    startThreadTurn,
  });
  const transcriptionOwnerKeyRef = useRef(transcriptionOwnerKey);
  useLayoutEffect(() => {
    transcriptionOwnerKeyRef.current = transcriptionOwnerKey;
  }, [transcriptionOwnerKey]);
  const onReplyToMessage = useCallback((text: string) => {
    const quoted = truncateReplyQuote(text);
    if (quoted.length === 0) return;
    useComposerQuoteStore.getState().requestQuote(quoted, transcriptionOwnerKeyRef.current);
  }, []);

  const handleTimelineInitialSettle = useCallback(() => {
    onChatTransitionSettle(routeThreadKey);
  }, [onChatTransitionSettle, routeThreadKey]);

  const activeEnvironmentCannotSync =
    activeEnvironment !== null &&
    (activeEnvironmentConnectionPhase === "offline" ||
      activeEnvironmentConnectionPhase === "error" ||
      (activeEnvironmentConnectionPhase === "available" &&
        routeServerThreadStatus !== "synchronizing"));
  const serverThreadDataReady =
    routeKind !== "server" ||
    activeEnvironmentCannotSync ||
    routeServerThreadStatus === "deleted" ||
    (routeServerThreadDetail !== null && routeServerThreadStatus === "live");
  const canSettleInitialChatLoad =
    (chatTransitionPhase === "blank" || chatTransitionPhase === "loading-indicator") &&
    serverThreadDataReady;

  useEffect(() => {
    if (chatTransitionPhase !== "blank" && chatTransitionPhase !== "loading-indicator") {
      return;
    }
    if (routeKind === "server" && routeServerThreadStatus === "deleted") {
      onChatTransitionSettle(routeThreadKey);
      return;
    }
    if (!activeThread) {
      return;
    }
    if (
      isDraftHeroState ||
      terminalMainSurfaceActive ||
      rightPanelMaximized ||
      (activeEnvironmentCannotSync && routeServerThreadDetail === null)
    ) {
      onChatTransitionSettle(routeThreadKey);
    }
  }, [
    activeEnvironmentCannotSync,
    activeThread,
    chatTransitionPhase,
    isDraftHeroState,
    onChatTransitionSettle,
    rightPanelMaximized,
    routeKind,
    routeServerThreadDetail,
    routeServerThreadStatus,
    routeThreadKey,
    terminalMainSurfaceActive,
  ]);

  const awaitingBootstrap = props.routeKind === "server" && props.awaitingBootstrap === true;
  // Empty state: no active thread
  if (!activeThread) {
    if (routeKind === "server" && (chatTransitionPhase !== "visible" || awaitingBootstrap)) {
      // Match the exact wrapper tree of the populated chat layout so
      // ChatLoadIndicator and the opacity-transition wrapper stay mounted in
      // place when activeThread arrives instead of hard-unmounting mid-fade.
      return (
        <ExpandedImagePreviewProvider
          fullScreenMobile={isPhonePortraitViewport}
          onOpen={onExpandTimelineImage}
        >
          {null}
          {null}
          <div
            ref={chatViewRootRef}
            className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background"
            data-embedded-side-chat={embeddedSideChat ? "true" : undefined}
            data-chat-quote-target={transcriptionOwnerKey}
          >
            {null}
            <div
              className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden"
              data-chat-column-maximized-away="false"
            >
              {null}
              <div
                aria-busy={chatTransitionPhase === "loading-indicator"}
                data-chat-load-phase={chatTransitionPhase}
                className={cn(
                  "flex min-h-0 min-w-0 flex-1 flex-col transition-opacity ease-out motion-reduce:transition-none",
                  chatTimelineTransitionClassName(chatTransitionPhase),
                )}
              />
              <ChatLoadIndicator visible={chatTransitionPhase === "loading-indicator"} />
            </div>
          </div>
        </ExpandedImagePreviewProvider>
      );
    }
    return embeddedSideChat ? <SideChatLoadingState /> : <NoActiveThreadState />;
  }

  const panelToggleControls = terminalMainSurfaceActive ? null : (
    <PanelLayoutControls
      // Catch-up can restore the thread shell before its project detail. The
      // panel is thread-owned (Browser, Plan, Diff, side chats); only the Files
      // and Terminal actions below require a project, so disabling the whole
      // toggle here made the sidebar unreachable precisely while syncing.
      rightPanelAvailable={activeThreadRef !== null}
      rightPanelOpen={rightPanelOpen}
      rightPanelShortcutLabel={shortcutLabelForCommand(keybindings, "rightPanel.toggle")}
      onToggleRightPanel={toggleRightPanel}
    />
  );
  const panelLayoutControls = terminalMainSurfaceActive ? null : (
    <div
      className={cn(
        "workspace-titlebar-controls z-50 gap-1 [-webkit-app-region:no-drag]",
        chatTransitionPhase === "visible" ? "pointer-events-auto" : "pointer-events-none",
      )}
      data-right-panel-layout-controls
    >
      {rightPanelOpen && !shouldUsePlanSidebarSheet ? (
        <RightPanelMaximizeControl
          maximized={rightPanelMaximized}
          onToggle={toggleRightPanelMaximized}
        />
      ) : null}
      {panelToggleControls}
    </div>
  );
  const artifactMenu =
    isServerThread && activeThreadRef ? (
      <ThreadArtifactMenu
        threadRef={activeThreadRef}
        activeArtifactId={
          activeRightPanelSurface?.kind === "artifact" ? activeRightPanelSurface.resourceId : null
        }
        onOpen={openArtifactSurface}
        onRequestNew={() => chatAuxDialogsRef.current?.openRequestArtifact()}
        onDeleteMany={() => chatAuxDialogsRef.current?.openBulkDeleteArtifacts()}
      />
    ) : null;
  const renderRightPanelSurface = (
    surface: RightPanelSurface | null,
    pane: "primary" | "secondary",
  ) => (
    <ChatRightPanelSurfaceContent
      surface={surface}
      pane={pane}
      activeThreadRef={activeThreadRef}
      activeThreadKey={activeThreadKey}
      activeProject={activeProject}
      activeWorkspaceRoot={activeWorkspaceRoot}
      environmentId={environmentId}
      composerDraftTarget={composerDraftTarget}
      keybindings={keybindings}
      availableEditors={availableEditors}
      configuredPreviewUrls={configuredPreviewUrls}
      promotingSideChatThreadId={promotingSideChatThreadId}
      activeTerminalLaunchContext={activeTerminalLaunchContext ?? null}
      terminalFocusRequestId={terminalFocusRequestId}
      newTerminalShortcutLabel={newTerminalShortcutLabel}
      closeTerminalShortcutLabel={closeTerminalShortcutLabel}
      diffPanelGitStatusResolutionKey={diffPanelGitStatusResolutionKey}
      initialDiffPanelGitScope={initialDiffPanelGitScope}
      taskList={taskList}
      panelProposedPlan={panelProposedPlan}
      planSidebarLabel={planSidebarLabel}
      gitCwd={gitCwd}
      timestampFormat={timestampFormat}
      shouldUsePlanSidebarSheet={shouldUsePlanSidebarSheet}
      planSidebarOpen={planSidebarOpen}
      codeSurfaceSaveControlRef={codeSurfaceSaveControlRef}
      onCloseSurface={(targetSurface) => {
        void closeRightPanelSurface(targetSurface);
      }}
      onPromoteSideChat={(targetSurface) => {
        void promoteSideChatSurface(targetSurface);
      }}
      renderEmbeddedSideChat={(targetSurface) =>
        activeThreadRef ? (
          <ChatViewWithTransition
            key={targetSurface.resourceId}
            environmentId={activeThreadRef.environmentId}
            threadId={ThreadId.make(targetSurface.resourceId)}
            routeKind="server"
            reserveTitleBarControlInset={false}
            embeddedSideChat
            embeddedPanelMaximized={rightPanelMaximized}
          />
        ) : null
      }
      onAddTerminalContext={addTerminalContextToDraft}
      onNewTerminal={addTerminalSurface}
      onActiveTerminalChange={activatePanelTerminal}
      onCloseTerminal={closePanelTerminal}
      onCodePendingChange={handleCodePendingChange}
      onClosePlanSidebar={closePlanSidebar}
      onClosePreviewPanel={closePreviewPanel}
      onOpenFileSurface={openFileSurface}
      onOpenFileInCodeSurface={openFileInCodeSurface}
      onFilePendingChange={handleFilePendingChange}
    />
  );
  const primaryRightPanelContent = renderRightPanelSurface(activeRightPanelSurface, "primary");
  const splitAvailableSurfaces = rightPanelState.surfaces.map((surface) => ({
    id: surface.id,
    title: resolveRightPanelSurfaceTitle(
      surface,
      activePreviewState.sessions,
      activeTerminalLabelsById,
    ),
    isPrimary: surface.id === activeRightPanelSurface?.id,
  }));
  // Always mount primary content inside RightPanelSplitLayout so toggling split
  // keeps the primary surface mounted without losing scroll, terminal, or webview state.
  const inlineRightPanelContent = (
    <RightPanelSplitLayout
      isSplit={Boolean(activeRightPanelSurface && visibleSecondaryRightPanelSurface)}
      direction={rightPanelSplitDirection}
      ratio={rightPanelSplitRatio}
      primaryContent={primaryRightPanelContent}
      secondaryContent={renderRightPanelSurface(visibleSecondaryRightPanelSurface, "secondary")}
      secondarySurfaceId={visibleSecondaryRightPanelSurface?.id ?? null}
      availableSurfaces={splitAvailableSurfaces}
      onRatioChange={setRightPanelSplitRatio}
      onSelectSecondarySurface={selectSecondaryRightPanelSurfaceById}
      onToggleDirection={toggleRightPanelSplitDirection}
      onSwapPanes={swapRightPanelSplitPanes}
      onCloseSplit={closeRightPanelSplit}
    />
  );
  const rightPanelContent = primaryRightPanelContent;

  const chatLayout = (
    <div
      ref={chatViewRootRef}
      className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background"
      data-embedded-side-chat={embeddedSideChat ? "true" : undefined}
      data-chat-quote-target={transcriptionOwnerKey}
    >
      {isServerThread && activeThreadRef ? (
        <ThreadArtifactDeepLinkOpener
          threadRef={activeThreadRef}
          requestedArtifactId={requestedArtifactId}
          onOpen={openArtifactSurface}
        />
      ) : null}
      <div
        className={cn(
          "relative flex min-h-0 min-w-0 flex-col overflow-x-hidden",
          rightPanelMaximized ? "w-0 flex-none" : "flex-1",
        )}
        data-chat-column-maximized-away={rightPanelMaximized ? "true" : "false"}
      >
        {projectScriptsPortalTarget && activeProject && !isBuiltInProject(activeProject)
          ? createPortal(
              <ProjectScriptsControlForProject
                key={activeThreadKey}
                environmentId={activeThread.environmentId}
                cwd={activeProject.workspaceRoot}
                scripts={visibleProjectScripts}
                keybindings={keybindings}
                preferredScriptId={lastInvokedScriptByProjectId[activeProject.id] ?? null}
                onRunScript={runProjectScript}
                onAddScript={saveProjectScript}
                onUpdateScript={updateProjectScript}
                onDeleteScript={deleteProjectScript}
                agentRequest={projectActionAgentRequest}
              />,
              projectScriptsPortalTarget,
            )
          : null}
        <div
          aria-busy={
            (showThreadSyncOverlay && !chatTransitionExpired) ||
            chatTransitionPhase === "loading-indicator"
          }
          data-chat-load-phase={chatTransitionPhase}
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col transition-opacity ease-out motion-reduce:transition-none",
            chatTimelineTransitionClassName(chatTransitionPhase),
          )}
        >
          {/* Top bar */}
          {showWorkspaceHeader ? (
            <header
              data-chat-header
              className={cn(
                "bg-background transition-[padding-left] duration-200 ease-out motion-reduce:transition-none",
                // The right padding lives in `--chat-header-pad-right` so the
                // header actions can subtract it when they reserve room for
                // the parked right-panel toggle (see ChatHeader).
                isElectron
                  ? cn(
                      "workspace-topbar drag-region relative pl-3 sm:pl-5 pr-[var(--chat-header-pad-right)] [--chat-header-pad-right:0.75rem] sm:[--chat-header-pad-right:1.25rem]",
                      reserveTitleBarControlInset &&
                        !inlineRightPanelOwnsTitleBar &&
                        "wco:[--chat-header-pad-right:var(--workspace-native-controls-inset)]",
                    )
                  : "workspace-topbar pl-[calc(env(safe-area-inset-left)+0.75rem)] pr-[var(--chat-header-pad-right)] [--chat-header-pad-right:calc(env(safe-area-inset-right)+0.75rem)] sm:pl-[calc(env(safe-area-inset-left)+1.25rem)] sm:[--chat-header-pad-right:calc(env(safe-area-inset-right)+1.25rem)]",
                isElectron
                  ? COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS
                  : COLLAPSED_SIDEBAR_TITLEBAR_INSET_MD_CLASS,
              )}
            >
              <ChatHeader
                activeThreadEnvironmentId={activeThread.environmentId}
                activeThreadId={activeThread.id}
                {...(routeKind === "draft" && draftId ? { draftId } : {})}
                activeThreadTitle={activeThread.title}
                activeProjectName={activeProject?.title}
                projectReadOnly={activeProject ? isBuiltInProject(activeProject) : false}
                activeProjectCwd={activeProject?.workspaceRoot ?? null}
                openInCwd={gitCwd}
                activeProjectScripts={visibleProjectScripts}
                preferredScriptId={
                  activeProject ? (lastInvokedScriptByProjectId[activeProject.id] ?? null) : null
                }
                keybindings={keybindings}
                availableEditors={availableEditors}
                rightPanelOpen={visibleRightPanelOpen}
                gitCwd={gitCwd}
                mainSurface={terminalUiState.mainSurface}
                terminalsWorking={activeTerminalActivity !== null}
                chatWorking={timelineIsWorking}
                onMainSurfaceChange={handleMainSurfaceChange}
                onNewThreadInProject={handleNewThreadInActiveProject}
                onRunProjectScript={runProjectScript}
                onAddProjectScript={saveProjectScript}
                onUpdateProjectScript={updateProjectScript}
                onDeleteProjectScript={deleteProjectScript}
                projectActionAgentRequest={projectActionAgentRequest}
              />
              {!visibleRightPanelOpen ? panelLayoutControls : null}
            </header>
          ) : null}
          {chatColumnHeader}

          <ThreadErrorBanner error={threadError} occurredAt={null} onDismiss={dismissThreadError} />
          {/* Main content area with optional plan sidebar */}
          <div className="flex min-h-0 min-w-0 flex-1">
            {/* Chat column */}
            <div
              ref={setChatMainPaneEl}
              data-chat-main-pane="true"
              className="relative flex min-h-0 min-w-0 flex-1 flex-col"
            >
              {providerAccountSwitch && !providerAccountSwitchHidden ? (
                <ProviderAccountSwitchOverlay
                  environmentLabel={activeEnvironment?.label}
                  state={providerAccountSwitch}
                  provider={
                    providerStatuses.find(
                      (provider) => provider.instanceId === providerAccountSwitch.instanceId,
                    ) ?? null
                  }
                  cancelling={providerAccountSwitchCancelling}
                  submittingCode={providerAccountSwitchSubmittingCode}
                  onCancel={() => void cancelActiveProviderAccountSwitch()}
                  onDismiss={dismissProviderAccountSwitch}
                  onOpenAuthLink={openProviderAuthenticationLink}
                  onOpenAuthLinkHere={
                    providerAuthOpensHere ? openProviderAuthenticationLinkHere : undefined
                  }
                  onRetry={() => {
                    retryProviderAccountSwitch(providerAccountSwitch.instanceId);
                  }}
                  onSubmitAuthCode={submitActiveProviderAuthenticationCode}
                />
              ) : null}
              {/* Provider status overlays the timeline without changing its content height. */}
              <div className="pointer-events-none absolute inset-x-0 top-0 z-20">
                <ProviderStatusBanner
                  status={visibleProviderStatus}
                  onDismiss={() => {
                    if (!providerStatusScopeKey || !providerStatusBannerKey) return;
                    setDismissedProviderBannerByScope((current) => ({
                      ...current,
                      [providerStatusScopeKey]: providerStatusBannerKey,
                    }));
                  }}
                />
              </div>
              {providerUsagePlacement === "draft-pane-top" ? (
                <ProviderUsagePlacementRow
                  placement={providerUsagePlacement}
                  {...(terminalMainSurfaceActive ? { className: "pb-3" } : {})}
                >
                  <ProviderUsageBar
                    environmentId={environmentId}
                    providers={providerStatuses}
                    activities={activeThread.activities}
                    selectedModelSelection={providerUsageModelSelection}
                    detailsSide={providerUsageDetailsSide(true)}
                    onRefreshProvider={refreshProviderUsage}
                    onSwitchUser={requestProviderAccountSwitch}
                    onUseReset={redeemProviderUsageReset}
                    renderAccounts={renderUsageClaudeAccounts}
                  />
                </ProviderUsagePlacementRow>
              ) : null}
              {terminalMainSurfaceActive && activeThreadRef ? (
                // Terminal mode: the thread's main column is the multi-pane
                // terminal workspace instead of the chat timeline + composer.
                <div
                  data-chat-pane-flexible="true"
                  className="relative flex min-h-0 min-w-0 flex-1 flex-col"
                >
                  <PersistentThreadTerminalDrawer
                    key={`main:${activeThreadKey ?? ""}`}
                    threadRef={activeThreadRef}
                    threadId={activeThreadRef.threadId}
                    visible
                    paneLayout={terminalFullscreen ? "tabs" : "split"}
                    fullscreen={terminalFullscreen}
                    // A phone has nowhere to toggle to, so the control is not
                    // offered: its only possible effect is to break the layout.
                    {...(phoneTerminalLayout
                      ? {}
                      : {
                          onToggleFullscreen: () =>
                            storeSetTerminalFullscreen(activeThreadRef, !terminalFullscreen),
                        })}
                    launchContext={activeTerminalLaunchContext ?? null}
                    focusRequestId={terminalFocusRequestId}
                    splitShortcutLabel={splitTerminalShortcutLabel ?? undefined}
                    splitVerticalShortcutLabel={splitTerminalVerticalShortcutLabel ?? undefined}
                    newShortcutLabel={newTerminalShortcutLabel ?? undefined}
                    closeShortcutLabel={closeTerminalShortcutLabel ?? undefined}
                    keybindings={keybindings}
                    onAddTerminalContext={addTerminalContextToDraft}
                  />
                  {visiblePushToTalkStatus ? (
                    // No composer rail exists in terminal mode, so the voice
                    // status floats bottom-center above the workspace.
                    <div className="pointer-events-none absolute inset-x-0 bottom-4 z-30 flex justify-center">
                      <VoiceTranscriptionStatusChip
                        status={visiblePushToTalkStatus}
                        label={visiblePushToTalkLabel}
                      />
                    </div>
                  ) : null}
                </div>
              ) : null}
              <div
                className="mx-auto w-full min-w-0 shrink-0 px-3"
                style={{ maxWidth: TIMELINE_CONTENT_MAX_WIDTH }}
              >
                {routeKind === "server" && props.notificationCard !== undefined ? (
                  props.notificationCard
                ) : (
                  <ChatNotificationHighlight
                    environmentId={activeThread.environmentId}
                    threadId={activeThread.id}
                    pendingInput={activePendingUserInput}
                  />
                )}
              </div>
              {/* Messages Wrapper */}
              <div
                data-chat-pane-flexible="true"
                data-chat-file-drop-active={isFileDragOverTimeline ? "true" : "false"}
                className={cn(
                  "relative flex min-h-0 flex-1 flex-col",
                  (terminalMainSurfaceActive || isDraftHeroState) && "hidden",
                  isFileDragOverTimeline && "ring-1 ring-inset ring-primary/70",
                )}
                onDragStartCapture={(event) => {
                  if (event.target instanceof HTMLImageElement) {
                    beginComposerImageDrag(event.dataTransfer, event.target);
                  }
                }}
                onDragEndCapture={endComposerImageDrag}
                onDragEnter={onTimelineFileDragEnter}
                onDragLeave={onTimelineFileDragLeave}
                onDragOver={onTimelineFileDragOver}
                onDrop={onTimelineFileDrop}
              >
                {/* Messages — LegendList handles virtualization and scrolling internally */}
                <MessagesTimeline
                  key={routeThreadKey}
                  canSettleInitialLoad={canSettleInitialChatLoad}
                  onInitialSettle={handleTimelineInitialSettle}
                  environmentUnreachable={threadEnvironmentUnreachable}
                  deliveredMessageIds={deliveredMessageIds}
                  pendingMessageIds={pendingMessageIds}
                  deliveryProviderName={deliveryProvider.name}
                  deliveryReceiptsExpected={deliveryProvider.receiptsExpected}
                  unsentMessage={unsentMessage}
                  sendingAgainMessageIds={sendingNowIdSet}
                  onSendAgain={sendUnsentMessageAgain}
                  newestUserMessageId={newestUserMessageId}
                  // Whenever the composer offers a stop button, the transcript has
                  // to say something is running. Interruptible pending work — a
                  // turn being recovered — is not `running`, so the timeline stayed
                  // silent while the composer showed a red stop: a state that
                  // looked active but never said "Working" (reported 2026-09-01).
                  isWorking={timelineIsWorking || isThreadInterruptible || showsBackgroundWork}
                  pendingContinuation={
                    visibleAgentAutoResumePending || visibleStartupAutoResumePending
                  }
                  workingStatusLabel={
                    // A steer held behind a running subagent stays plain "Working":
                    // the user doesn't need the plumbing (asked 2026-11-16).
                    compactionOperationStage === "compacting"
                      ? "Compacting context"
                      : compactionOperationStage === "continuing"
                        ? "Continuing conversation"
                        : visibleStartupAutoResumePending
                          ? "Auto-resuming thread"
                          : visibleAgentAutoResumePending
                            ? "Agent auto-resuming"
                            : showsBackgroundWork
                              ? describeRunningBackgroundTasks(runningBackgroundTasks.length)
                              : !timelineIsWorking && isThreadInterruptible
                                ? // Reached only via the branch above: nothing is
                                  // streaming, but a queued send is being started
                                  // or an interrupted turn recovered. "Working for
                                  // X" would be wrong — no work is going out — so
                                  // say what it is.
                                  (describePendingTurnStart({
                                    pendingWork: serverPendingWork,
                                    latestTurnState: activeLatestTurn?.state ?? null,
                                    sessionProviderInstanceId:
                                      activeThread.session?.providerInstanceId ?? null,
                                    requestedProviderInstanceId:
                                      activeThread.modelSelection.instanceId,
                                    providerName: deliveryProvider.requestedName,
                                  }) ?? "Recovering the interrupted response")
                                : // A turn that happens to have compacted earlier is just a
                                  // turn; labelling the rest of it "Continuing after
                                  // compaction" pins an implementation detail to the status
                                  // line long after it stopped being what is happening. The
                                  // default elapsed "Working for X" is the honest read.
                                  null
                  }
                  activeTurnInProgress={timelineIsWorking || !latestTurnSettled}
                  activeTurnStartedAt={timelineWorkStartedAt}
                  listRef={legendListRef}
                  timelineEntries={timelineEntries}
                  latestTurn={activeLatestTurn}
                  runningTurnId={
                    activeThread.session?.status === "running"
                      ? activeThread.session.activeTurnId
                      : null
                  }
                  turnDiffSummaryByAssistantMessageId={turnDiffSummaryByAssistantMessageId}
                  turnFileReferences={turnFileReferences}
                  activeThreadEnvironmentId={activeThread.environmentId}
                  routeThreadKey={routeThreadKey}
                  onOpenTurnDiff={onOpenTurnDiff}
                  revertTurnCountByUserMessageId={revertTurnCountByUserMessageId}
                  onRevertUserMessage={onRevertUserMessage}
                  onEditUserMessage={isServerThread ? onEditUserMessage : undefined}
                  onReplyToMessage={onReplyToMessage}
                  onDeleteMessage={onDeleteMessage}
                  isRevertingCheckpoint={isRevertingCheckpoint}
                  onImageExpand={onExpandTimelineImage}
                  markdownCwd={gitCwd ?? undefined}
                  resolvedTheme={resolvedTheme}
                  diffThemeName={diffThemeName}
                  timestampFormat={timestampFormat}
                  workspaceRoot={activeWorkspaceRoot}
                  skills={activeProviderStatus?.skills ?? EMPTY_PROVIDER_SKILLS}
                  slashCommands={
                    activeProviderStatus?.slashCommands ?? EMPTY_PROVIDER_SLASH_COMMANDS
                  }
                  followEnd={timelineLiveFollowEnabled}
                  initialScrollAtEnd={restoredTimelineScroll?.followEnd ?? true}
                  initialScrollOffset={
                    restoredTimelineScroll?.followEnd === false
                      ? restoredTimelineScroll.scrollOffset
                      : null
                  }
                  onIsAtEndChange={onIsAtEndChange}
                  onManualNavigation={cancelTimelineLiveFollowForUserNavigation}
                  onScrollStateChange={onTimelineScrollStateChange}
                  hideEmptyPlaceholder={isDraftHeroState || threadDetailLoading}
                  topFadeEnabled={!hasOverlayTimelineTopBanner}
                  onCompactAndContinue={onTimelineCompactAndContinue}
                  isCompactAndContinueBusy={isCompactAndContinueBusy}
                  resumableAssistantMessageId={resumableAssistantMessageId}
                  resumableRuntimeErrorActivityId={resumableRuntimeErrorActivityId}
                  onResumeIncompleteTurn={onTimelineResumeIncompleteTurn}
                  isResumeIncompleteTurnBusy={isResumeIncompleteTurnBusy}
                  isResumeIncompleteTurnDisabled={activeEnvironmentUnavailable}
                  hasOlderHistory={hasOlderThreadHistory}
                  olderHistoryMessageCount={olderHistoryMessageCount}
                  olderHistoryLoading={olderHistoryLoading}
                  onLoadOlderHistory={loadOlderThreadHistory}
                  proposedPlanStatuses={proposedPlanStatuses}
                  proposedPlanMarkdowns={proposedPlanMarkdowns}
                  onImplementProposedPlan={onImplementTimelinePlan}
                />

                {showThreadSyncOverlay &&
                threadSyncPhase &&
                chatTransitionPhase === "visible" &&
                !chatTransitionExpired ? (
                  <ThreadSyncOverlay phase={threadSyncPhase} />
                ) : null}

                {/* scroll to end pill — shown when user has scrolled away from the live edge */}
                {scrollToEndChipVisible && (
                  <TimelineScrollToEndButton onScrollToEnd={() => scrollToEnd(true)} />
                )}
              </div>

              {/* The complete draft form takes space below the header and usage row, and scrolls when it cannot fit. */}
              <div
                ref={setComposerOverlayElement}
                data-chat-composer-overlay="true"
                data-chat-footer-layout={chatFooterLayout.mode}
                data-chat-footer-measured-height={composerOverlayHeight}
                data-chat-footer-reserved-inset={chatFooterLayout.timelineEndInset}
                data-chat-footer-keyboard-offset={phoneVisualViewportBottomInset}
                data-chat-composer-phone-focused={phoneComposerFocused ? "true" : "false"}
                data-chat-composer-viewport-inset={phoneVisualViewportBottomInset}
                data-chat-composer-focused-answer={hasFocusedPhonePendingAnswer || undefined}
                className={cn(
                  chatFooterLayout.mode === "draft-hero-flow"
                    ? "relative z-20 flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain"
                    : chatFooterLayout.mode === "draft-docked-overlay"
                      ? "pointer-events-none absolute inset-x-0 bottom-0 z-20 overscroll-none pt-1.5 sm:pt-2"
                      : "pointer-events-none relative z-20 shrink-0 overscroll-none pt-1.5 sm:pt-2",
                  terminalMainSurfaceActive && "hidden",
                )}
                style={
                  chatFooterLayout.bottomOffset > 0
                    ? { bottom: `${chatFooterLayout.bottomOffset}px` }
                    : chatFooterLayout.marginBottom > 0
                      ? { marginBottom: `${chatFooterLayout.marginBottom}px` }
                      : undefined
                }
              >
                <div
                  ref={attachDraftHeroTransitionGroupRef}
                  className={cn(
                    "chat-composer-horizontal-inset w-full",
                    chatFooterLayout.mode === "draft-hero-flow" && "my-auto shrink-0 py-6",
                  )}
                >
                  {isDraftHeroState && !dockPhoneDraftComposer ? (
                    <div>
                      <div
                        className="pb-6"
                        style={
                          forceExpandedMobileComposer
                            ? {
                                viewTransitionName: MOBILE_DRAFT_HEADLINE_VIEW_TRANSITION_NAME,
                              }
                            : undefined
                        }
                      >
                        <DraftHeroHeadline
                          activeProjectRef={activeProjectRef}
                          activeProjectTitle={activeProject?.title ?? null}
                        />
                        {routeThreadRef ? (
                          <div className="pointer-events-auto mt-4 flex justify-center">
                            <div className="inline-flex items-center gap-0.5 rounded-full border border-border bg-background/80 p-0.5 text-xs">
                              <button
                                type="button"
                                className="inline-flex items-center gap-1.5 rounded-full bg-accent px-3 py-1 text-foreground"
                                aria-pressed
                              >
                                <MessageSquareIcon className="size-3" />
                                Chat
                              </button>
                              <button
                                type="button"
                                className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-muted-foreground transition-colors hover:text-foreground"
                                onClick={() => handleMainSurfaceChange("terminal")}
                              >
                                <TerminalSessionIcon
                                  className="size-3"
                                  working={activeTerminalActivity !== null}
                                />
                                Terminal
                              </button>
                            </div>
                          </div>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                  <ComposerStatusRail
                    voice={
                      visiblePushToTalkStatus ? (
                        <VoiceTranscriptionStatusChip
                          status={visiblePushToTalkStatus}
                          label={visiblePushToTalkLabel}
                        />
                      ) : null
                    }
                    usage={
                      providerUsagePlacement === "active-footer" ? (
                        <ProviderUsageBar
                          environmentId={environmentId}
                          providers={providerStatuses}
                          activities={activeThread.activities}
                          selectedModelSelection={providerUsageModelSelection}
                          detailsSide={providerUsageDetailsSide(false)}
                          onRefreshProvider={refreshProviderUsage}
                          onSwitchUser={requestProviderAccountSwitch}
                          onUseReset={redeemProviderUsageReset}
                          renderAccounts={renderUsageClaudeAccounts}
                        />
                      ) : null
                    }
                    actions={
                      (connectionChipShown && activeEnvironmentUnavailableState) ||
                      activeSideChatActivity ||
                      activeTerminalActivity ||
                      queuedMessagesChip ||
                      providerTasksChip ||
                      outboxChipPhase !== "hidden" ? (
                        <>
                          {connectionChipShown && activeEnvironmentUnavailableState ? (
                            <ComposerConnectionChip
                              title={`${activeEnvironmentUnavailableState.label}: ${connectionStatusTitle(activeEnvironmentUnavailableState.connection)}`}
                              description={
                                canQueueLocalMessage
                                  ? "Messages sent now are saved on this device and dispatch when the connection returns."
                                  : (activeEnvironmentUnavailableState.connection.error ??
                                    "Reconnect this environment before sending messages or running actions.")
                              }
                              reconnecting={
                                activeEnvironmentUnavailableState.connection.phase ===
                                  "connecting" ||
                                activeEnvironmentUnavailableState.connection.phase ===
                                  "reconnecting"
                              }
                              onReconnect={() =>
                                void handleReconnectActiveEnvironment(
                                  activeEnvironmentUnavailableState.environmentId,
                                )
                              }
                              onConnections={() => void navigate({ to: "/settings/connections" })}
                            />
                          ) : null}
                          {outboxChipPhase !== "hidden" ? (
                            <OfflineOutboxChip
                              phase={outboxChipPhase}
                              messages={outboxMessages}
                              timestampFormat={timestampFormat}
                              onRetry={retryOutboxMessage}
                              onRemove={removeOutboxMessage}
                            />
                          ) : null}
                          {activeTerminalActivity ? (
                            <button
                              aria-label={`${activeTerminalActivity.count} ${activeTerminalActivity.count === 1 ? "terminal is" : "terminals are"} working. Open the terminal workspace.`}
                              className={cn(
                                COMPOSER_STATUS_COUNT_CHIP_CLASS_NAME,
                                COMPOSER_WORKING_CHIP_CLASS_NAME,
                              )}
                              data-chat-composer-status-chip="terminals"
                              onClick={openWorkingTerminal}
                              title="Open a working terminal"
                              type="button"
                            >
                              <TerminalSessionIcon className="size-3" working />
                              <span aria-hidden className="tabular-nums">
                                {activeTerminalActivity.count}
                              </span>
                            </button>
                          ) : null}
                          {activeSideChatActivity ? (
                            <button
                              aria-label={`${activeSideChatActivity.count} side ${activeSideChatActivity.count === 1 ? "chat is" : "chats are"} working. Open the first working side chat.`}
                              className={cn(
                                COMPOSER_STATUS_COUNT_CHIP_CLASS_NAME,
                                COMPOSER_WORKING_CHIP_CLASS_NAME,
                              )}
                              data-chat-composer-status-chip="side-chats"
                              onClick={openWorkingSideChat}
                              title="Open a working side chat"
                              type="button"
                            >
                              <SideChatSessionIcon className="size-3" working />
                              <span aria-hidden className="tabular-nums">
                                {activeSideChatActivity.count}
                              </span>
                            </button>
                          ) : null}
                          {providerTasksChip}
                          {queuedMessagesChip}
                        </>
                      ) : null
                    }
                  />
                  <div className="pointer-events-auto relative z-10">
                    <ComposerBannerStack className="relative z-0" items={composerBannerItems} />
                    {activeProject ? (
                      <ProjectFolderMissingBanner
                        environmentId={activeProject.environmentId}
                        project={activeProject}
                      />
                    ) : null}
                    {threadPause !== null ? (
                      <ThreadPausedCard
                        {...threadPause}
                        resuming={isResumeIncompleteTurnBusy}
                        disabled={activeEnvironmentUnavailable || isWorking}
                        onResume={onResumePausedClicked}
                        onSwitchModel={switchPausedThreadModel}
                        onSwitchAccount={switchPausedThreadAccount}
                        {...(pausedProviderIsClaude
                          ? {
                              renderAccounts: (close: () => void) =>
                                renderClaudeAccounts({
                                  activeInstanceId: pausedInstanceId,
                                  activeModel: pausedModel,
                                  onUseAccount: (instanceId, model) =>
                                    switchPausedThreadAccount({
                                      instanceId,
                                      model,
                                      label: "",
                                      percentLeft: null,
                                    }),
                                  onSwitchUser: () => threadPause.onSignInAnother?.(),
                                  close,
                                }),
                            }
                          : {})}
                        onDismiss={dismissThreadError}
                        onResetSession={() => void resetFailedThreadSession()}
                        {...(hostRepairErrorKey && hostRepairStartedErrorKey !== hostRepairErrorKey
                          ? { onFixWithAi: () => void startHostRepairForThreadError() }
                          : {})}
                        fixingWithAi={
                          hostRepairErrorKey !== null &&
                          hostRepairStartingErrorKey === hostRepairErrorKey
                        }
                      />
                    ) : null}
                    {visibleTakenOverPreviewTabs.length > 0 ? (
                      <PreviewHandBackBar
                        tabs={visibleTakenOverPreviewTabs}
                        disabled={isHandingBackPreviewTabs}
                        onHandBackAll={handBackTakenOverPreviewTabs}
                        onFocusTab={focusTakenOverPreviewTab}
                      />
                    ) : null}
                    {waitingOnYouAttachment && activeThreadKey ? (
                      <WaitingOnYouComposerTag
                        attachment={waitingOnYouAttachment}
                        onDetach={() => detachWaitingOnYou(activeThreadKey)}
                      />
                    ) : null}
                    {activeShipItCta &&
                    activePendingApproval === null &&
                    pendingUserInputs.length === 0 ? (
                      <ShipItCtaBar
                        key={`${activeThreadKey ?? "none"}:${activeShipItCta.ctaId}`}
                        cta={activeShipItCta}
                        disabled={isSendBusy || isConnecting || activeProviderAuthenticationPaused}
                        onConfirmShip={onConfirmShipIt}
                        onDismiss={dismissShipItCta}
                      />
                    ) : null}
                    <ShipItRocketOverlay
                      launch={shipItRocketLaunch}
                      onComplete={handleShipItRocketComplete}
                    />
                    {routeKind === "server" && !embeddedSideChat ? (
                      <ComposerAgentCall environmentId={environmentId} threadId={threadId} />
                    ) : null}
                    <div
                      className="relative"
                      style={
                        forceExpandedMobileComposer
                          ? { viewTransitionName: MOBILE_COMPOSER_VIEW_TRANSITION_NAME }
                          : undefined
                      }
                    >
                      <div
                        data-chat-composer-shell="true"
                        className={cn(
                          "chat-composer-glass-shell chat-composer-measure relative",
                          showComposerContextStrip && "chat-composer-glass-shell-with-context",
                        )}
                      >
                        <div className="chat-composer-glass-host relative z-10 w-full rounded-[22px]">
                          <div ref={attachDraftHeroComposerAnchorRef} className="relative z-10">
                            <ChatComposer
                              composerRef={composerRef}
                              composerDraftTarget={composerDraftTarget}
                              environmentId={environmentId}
                              routeKind={routeKind}
                              routeThreadRef={routeThreadRef}
                              draftId={draftId}
                              activeThreadId={activeThreadId}
                              activeThreadEnvironmentId={activeThread?.environmentId}
                              activeThread={activeThread}
                              isServerThread={isServerThread}
                              isLocalDraftThread={isLocalDraftThread}
                              forceExpandedOnMobile={
                                forceExpandedMobileComposer && isDraftHeroState
                              }
                              acceptUntargetedQuotes={!embeddedSideChat}
                              projectSelectionRequired={
                                isLocalDraftThread && activeProject === null
                              }
                              canReferenceLocalFiles={canReferenceLocalFiles}
                              phase={phase}
                              isInterruptible={isThreadInterruptible}
                              isConnecting={isConnecting}
                              isSendBusy={isSendBusy}
                              sendDisabledReason={resolveSendDisabledReason({
                                providerAuthenticationPaused: activeProviderAuthenticationPaused,
                                threadCatchingUp: threadCatchingUp && !activeThread,
                              })}
                              isPreparingWorktree={isPreparingWorktree}
                              pushToTalkStatus={visiblePushToTalkStatus}
                              pushToTalkDisabled={
                                !pushToTalkEnabledRef.current ||
                                pendingUserInputs.length > 0 ||
                                visiblePushToTalkStatus !== null
                              }
                              pushToTalkDisabledReason={
                                pendingUserInputs.length > 0
                                  ? "Answer this question with text"
                                  : null
                              }
                              isApplyingSettings={isApplyingComposerSettings}
                              isInterrupting={isInterrupting}
                              hasQueuedSendNow={hasQueuedGrokMessages}
                              isPromotingQueued={isPromotingQueuedMessages}
                              environmentUnavailable={
                                canQueueLocalMessage ? null : activeEnvironmentUnavailableState
                              }
                              activePendingApproval={activePendingApproval}
                              pendingApprovals={pendingApprovals}
                              pendingUserInputs={pendingUserInputs}
                              activePendingProgress={activePendingProgress}
                              activePendingResolvedAnswers={activePendingResolvedAnswers}
                              activePendingIsResponding={activePendingIsResponding}
                              activePendingDraftAnswers={activePendingDraftAnswers}
                              activePendingQuestionIndex={activePendingQuestionIndex}
                              respondingRequestIds={respondingRequestIds}
                              respondingUserInputRequestIds={respondingUserInputRequestIds}
                              onRespondToActivePendingUserInput={onRespondToUserInput}
                              showPlanFollowUpPrompt={showPlanFollowUpPrompt}
                              activeProposedPlan={activeProposedPlan}
                              activePlan={taskList}
                              sidebarProposedPlan={panelProposedPlan?.plan ?? null}
                              planSidebarLabel={planSidebarLabel}
                              planSidebarOpen={planSidebarOpen}
                              runtimeMode={runtimeMode}
                              interactionMode={interactionMode}
                              lockedProvider={lockedProvider}
                              providerStatuses={providerStatuses as ServerProvider[]}
                              activeProjectDefaultModelSelection={
                                activeProject?.defaultModelSelection
                              }
                              activeThreadModelSelection={activeThread?.modelSelection}
                              activeThreadActivities={activeThread?.activities}
                              persistModelSelectionAsDefault={persistComposerModelDefaults}
                              resolvedTheme={resolvedTheme}
                              settings={settings}
                              keybindings={keybindings}
                              terminalOpen={terminalMainSurfaceActive}
                              gitCwd={gitCwd}
                              promptRef={promptRef}
                              composerImagesRef={composerImagesRef}
                              composerTerminalContextsRef={composerTerminalContextsRef}
                              composerElementContextsRef={composerElementContextsRef}
                              onSend={onSend}
                              onPushToTalkToggle={() => pushToTalkToggleRef.current()}
                              activeProviderAccountSwitch={providerAccountSwitch}
                              onSwitchProviderAccount={requestProviderAccountSwitch}
                              onSignInProviderAccount={beginProviderAccountSwitch}
                              onAddProviderAccount={addClaudeAccount}
                              onRemoveProviderAccount={removeClaudeAccount}
                              onShowProviderAccountSwitch={showProviderAccountSwitch}
                              onManageProviderAccounts={manageProviderAccounts}
                              onApplySettings={onApplyComposerSettings}
                              onPromoteQueued={() => void promoteQueuedMessagesNow()}
                              onInterrupt={onInterrupt}
                              onImplementPlanInNewThread={onImplementPlanInNewThread}
                              onRespondToApproval={onRespondToApproval}
                              onSelectActivePendingUserInputOption={
                                onSelectActivePendingUserInputOption
                              }
                              onAdvanceActivePendingUserInput={onAdvanceActivePendingUserInput}
                              askFewerQuestionsAvailable={askFewerQuestionsAvailable}
                              onPreviousActivePendingUserInputQuestion={
                                onPreviousActivePendingUserInputQuestion
                              }
                              onChangeActivePendingUserInputCustomAnswer={
                                onChangeActivePendingUserInputCustomAnswer
                              }
                              onProviderModelSelect={onProviderModelSelect}
                              toggleInteractionMode={toggleInteractionMode}
                              setInteractionMode={handleInteractionModeChange}
                              handleRuntimeModeChange={handleRuntimeModeChange}
                              handleInteractionModeChange={handleInteractionModeChange}
                              togglePlanSidebar={togglePlanSidebar}
                              scheduleComposerFocus={scheduleComposerFocus}
                              setThreadError={setThreadError}
                              onExpandImage={onExpandTimelineImage}
                            />
                          </div>
                        </div>
                        <div className="min-h-0">
                          <div
                            data-terminal-open={terminalMainSurfaceActive ? "true" : undefined}
                            className="relative z-0"
                          >
                            {showComposerContextStrip && (
                              <div className="pointer-events-auto">
                                <BranchToolbar
                                  environmentId={activeThread.environmentId}
                                  threadId={activeThread.id}
                                  {...(routeKind === "draft" && draftId ? { draftId } : {})}
                                  onEnvModeChange={onEnvModeChange}
                                  startFromOrigin={startFromOrigin}
                                  onStartFromOriginChange={onStartFromOriginChange}
                                  {...(canOverrideServerThreadEnvMode
                                    ? { effectiveEnvModeOverride: envMode }
                                    : {})}
                                  {...(canOverrideServerThreadEnvMode
                                    ? {
                                        activeThreadBranchOverride: activeThreadBranch,
                                        onActiveThreadBranchOverrideChange:
                                          setPendingServerThreadBranch,
                                      }
                                    : {})}
                                  envLocked={envLocked}
                                  onComposerFocusRequest={scheduleComposerFocus}
                                  {...(canCheckoutPullRequestIntoThread
                                    ? { onCheckoutPullRequestRequest: openPullRequestDialog }
                                    : {})}
                                  {...(hasMultipleEnvironments ? { onEnvironmentChange } : {})}
                                  availableEnvironments={logicalProjectEnvironments}
                                />
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                      <div
                        aria-hidden
                        className="h-[calc(env(safe-area-inset-bottom)+1rem)] sm:h-[calc(env(safe-area-inset-bottom)+1.25rem)]"
                      />
                    </div>
                  </div>
                </div>
              </div>

              {activeThreadRef && activePreviewMiniPlayer ? (
                <ThreadPreviewMiniPlayer
                  key={`${activeThreadKey}:${activePreviewMiniPlayer.tabId}`}
                  threadRef={activeThreadRef}
                  tabId={activePreviewMiniPlayer.tabId}
                  bottomInset={isDraftHeroState ? 0 : floatingFooterBottomInset}
                  activePanelTabId={
                    previewPanelOpen
                      ? (activeRightPanelSurface?.kind === "preview" &&
                          activeRightPanelSurface.resourceId === activePreviewMiniPlayer.tabId) ||
                        (visibleSecondaryRightPanelSurface?.kind === "preview" &&
                          visibleSecondaryRightPanelSurface.resourceId ===
                            activePreviewMiniPlayer.tabId)
                        ? activePreviewMiniPlayer.tabId
                        : (visibleRightPanelPreviewSurface?.resourceId ?? null)
                      : null
                  }
                />
              ) : null}

              {overviewPanelAllowed && overviewPanelWidth !== null && activeThreadRef ? (
                chatOverviewPanelCollapsed ? (
                  <ChatOverviewCollapsedToggle
                    offsetForTopBanner={visibleProviderStatus !== null}
                    hasActiveIndicator={overviewHasActiveIndicator}
                    onExpand={expandOverviewPanel}
                  />
                ) : (
                  <ChatOverviewPanel
                    threadRef={activeThreadRef}
                    isServerThread={isServerThread}
                    resolvedTheme={resolvedTheme}
                    panelWidth={overviewPanelWidth}
                    offsetForTopBanner={visibleProviderStatus !== null}
                    reserveBottomForMiniPlayer={activePreviewMiniPlayer !== null}
                    gitStatus={gitStatusQuery.data ?? null}
                    isGitRepo={isGitRepo}
                    isWorktree={activeThreadWorktreePath !== null}
                    sideChats={embeddedSideChat ? EMPTY_OVERVIEW_SIDE_CHATS : overviewSideChats}
                    sideChatAvailable={sideChatAvailable}
                    taskList={taskList}
                    hasProposedPlan={panelProposedPlan !== null}
                    planSidebarLabel={planSidebarLabel}
                    runningBackgroundTasks={runningBackgroundTasks}
                    terminals={embeddedSideChat ? EMPTY_OVERVIEW_TERMINALS : overviewTerminals}
                    browserTabs={overviewBrowserTabs}
                    browserControllerByTabId={previewControllerByTabId}
                    filesAvailable={activeProject !== null}
                    // Its turn diffs, plan and terminals are its own; the parent's
                    // panel would show the parent's, so they stay out of reach.
                    diffAvailable={!embeddedSideChat && isServerThread && isGitRepo}
                    remoteEnvironmentLabel={overviewRemoteEnvironmentLabel}
                    messageCount={activeThread.messages.length}
                    checkpointCount={turnDiffSummaries.length}
                    onCollapse={collapseOverviewPanel}
                    onOpenDiff={addDiffSurface}
                    onOpenFile={openOverviewFile}
                    onOpenFiles={openOverviewFiles}
                    onOpenSideChat={openOverviewSideChat}
                    onAddSideChat={addSideChatSurface}
                    {...(embeddedSideChat ? {} : { onOpenPlan: openOverviewPlan })}
                    onOpenArtifact={
                      embeddedSideChat ? openEmbeddedOverviewArtifact : openArtifactSurface
                    }
                    {...(isServerThread
                      ? {
                          onRequestArtifact: () => chatAuxDialogsRef.current?.openRequestArtifact(),
                        }
                      : {})}
                    onOpenTerminal={openOverviewTerminal}
                    {...(activeProject !== null && !embeddedSideChat
                      ? { onOpenNewTerminal: addTerminalSurface }
                      : {})}
                    onOpenPort={openOverviewPort}
                    onOpenBrowserTab={openOverviewBrowserTab}
                  />
                )
              ) : null}

              {pendingProviderAccountSwitchInstanceId !== null &&
              providerStatuses.find(
                (provider) => provider.instanceId === pendingProviderAccountSwitchInstanceId,
              )?.driver === "deepcode" ? (
                <ProviderApiKeyAccountDialog
                  environmentId={environmentId}
                  instanceId={pendingProviderAccountSwitchInstanceId}
                  onClose={clearPendingProviderAccountSwitch}
                />
              ) : (
                <ProviderAccountSwitchConfirmation
                  open={pendingProviderAccountSwitchInstanceId !== null}
                  environmentLabel={activeEnvironment?.label ?? null}
                  authenticationPaused={activeProviderAuthenticationPaused}
                  onClose={clearPendingProviderAccountSwitch}
                  onConfirm={() => {
                    const instanceId = pendingProviderAccountSwitchInstanceId;
                    clearPendingProviderAccountSwitch();
                    if (instanceId) void beginProviderAccountSwitch(instanceId);
                  }}
                />
              )}

              <SwitchUsageLockedThreadsDialog
                open={
                  pendingUsageLockedSwitch !== null && pendingUsageLockedSwitch.threads.length > 0
                }
                targetModelName={pendingUsageLockedSwitch?.targetModelName ?? ""}
                threads={pendingUsageLockedSwitch?.threads ?? []}
                mode={pendingUsageLockedSwitch?.mode ?? "before-switch"}
                onClose={() => setPendingUsageLockedSwitch(null)}
                onConfirm={(selectedIds) => {
                  const pending = pendingUsageLockedSwitch;
                  setPendingUsageLockedSwitch(null);
                  if (!pending) return;
                  pending.applyThisChat?.();
                  if (selectedIds.length > 0) {
                    const selectedSet = new Set(selectedIds);
                    const chosen = pending.threads.filter((thread) => selectedSet.has(thread.id));
                    void resumeUsageLockedChoices(chosen);
                  }
                }}
              />

              {pullRequestDialogState ? (
                <PullRequestThreadDialog
                  key={pullRequestDialogState.key}
                  open
                  environmentId={activeThread.environmentId}
                  threadId={activeThread.id}
                  cwd={activeProject?.workspaceRoot ?? null}
                  initialReference={pullRequestDialogState.initialReference}
                  onOpenChange={(open) => {
                    if (!open) {
                      closePullRequestDialog();
                    }
                  }}
                  onPrepared={handlePreparedPullRequestThread}
                />
              ) : null}
            </div>
            {/* end chat column */}
          </div>
          {/* end horizontal flex container */}
        </div>
        <ChatLoadIndicator visible={chatTransitionPhase === "loading-indicator"} />
      </div>

      {!shouldUsePlanSidebarSheet && activeThreadRef ? (
        <RightPanelTabs
          key={routeThreadKey}
          mode="inline"
          open={visibleRightPanelOpen}
          maximized={rightPanelMaximized}
          panelWidth={rightPanelState.panelWidth}
          onPanelWidthChange={setRightPanelWidth}
          layoutControls={panelLayoutControls}
          surfaces={rightPanelState.surfaces}
          activeSurfaceId={activeRightPanelSurface?.id ?? null}
          secondarySurfaceId={visibleSecondaryRightPanelSurface?.id ?? null}
          pendingSurfaceIds={pendingFileSurfaceIds}
          previewSessions={activePreviewState.sessions}
          previewControllerByTabId={previewControllerByTabId}
          floatingPreviewTabIds={floatingPreviewTabIds}
          terminalLabelsById={activeTerminalLabelsById}
          sideChatStatusByThreadId={sideChatStatusByThreadId}
          onActivate={activateRightPanelSurface}
          onOpenInSplit={openRightPanelSurfaceInSplit}
          onOpenKindInSplit={openKindInRightPanelSplit}
          onToggleSplit={toggleRightPanelSplit}
          onSwapSplit={swapRightPanelSplitPanes}
          onCloseSplit={closeRightPanelSplit}
          splitShortcutLabel={shortcutLabelForCommand(keybindings, "rightPanel.toggleSplit")}
          onCloseSurface={closeRightPanelSurface}
          onCloseOtherSurfaces={closeOtherRightPanelSurfaces}
          onCloseSurfacesToRight={closeRightPanelSurfacesToRight}
          onCloseAllSurfaces={closeAllRightPanelSurfaces}
          onReorderSurface={reorderRightPanelSurface}
          onRenameSurface={renameRightPanelSurface}
          onCopyFilePath={copyRightPanelFilePath}
          onCopySideChatId={copySideChatId}
          onAddBrowser={createBrowserSurface}
          onAddSimulator={addSimulatorSurface}
          onAddTerminal={addTerminalSurface}
          onAddCode={addCodeSurface}
          onAddDiff={addDiffSurface}
          onAddFiles={addFilesSurface}
          onAddSideChat={addSideChatSurface}
          browserAvailable={isPreviewSupportedInRuntime()}
          simulatorAvailable={isPreviewSupportedInRuntime()}
          codeAvailable={activeProject !== null}
          diffAvailable={isServerThread && isGitRepo}
          filesAvailable={activeProject !== null}
          sideChatAvailable={sideChatAvailable}
          artifactMenu={artifactMenu}
        >
          {inlineRightPanelContent}
        </RightPanelTabs>
      ) : null}
      {shouldUsePlanSidebarSheet && activeThreadRef ? (
        <RightPanelSheet
          key={routeThreadKey}
          open={visibleRightPanelOpen}
          onClose={planSidebarOpen ? closePlanSidebar : closePreviewPanel}
        >
          <RightPanelTabs
            mode="sheet"
            layoutControls={panelToggleControls}
            surfaces={rightPanelState.surfaces}
            activeSurfaceId={activeRightPanelSurface?.id ?? null}
            pendingSurfaceIds={pendingFileSurfaceIds}
            previewSessions={activePreviewState.sessions}
            previewControllerByTabId={previewControllerByTabId}
            floatingPreviewTabIds={floatingPreviewTabIds}
            terminalLabelsById={activeTerminalLabelsById}
            sideChatStatusByThreadId={sideChatStatusByThreadId}
            onActivate={activateRightPanelSurface}
            onCloseSurface={closeRightPanelSurface}
            onCloseOtherSurfaces={closeOtherRightPanelSurfaces}
            onCloseSurfacesToRight={closeRightPanelSurfacesToRight}
            onCloseAllSurfaces={closeAllRightPanelSurfaces}
            onReorderSurface={reorderRightPanelSurface}
            onRenameSurface={renameRightPanelSurface}
            onCopyFilePath={copyRightPanelFilePath}
            onCopySideChatId={copySideChatId}
            onAddBrowser={createBrowserSurface}
            onAddSimulator={addSimulatorSurface}
            onAddTerminal={addTerminalSurface}
            onAddCode={addCodeSurface}
            onAddDiff={addDiffSurface}
            onAddFiles={addFilesSurface}
            onAddSideChat={addSideChatSurface}
            browserAvailable={isPreviewSupportedInRuntime()}
            simulatorAvailable={isPreviewSupportedInRuntime()}
            codeAvailable={activeProject !== null}
            diffAvailable={isServerThread && isGitRepo}
            filesAvailable={activeProject !== null}
            sideChatAvailable={sideChatAvailable}
            artifactMenu={artifactMenu}
          >
            {rightPanelContent}
          </RightPanelTabs>
        </RightPanelSheet>
      ) : null}

      {/* Phones and tablets: recording takes over the screen until Done or Cancel. */}
      {voiceNoteStream !== null && hasCoarsePointer ? (
        <VoiceNoteRecordingOverlay
          stream={voiceNoteStream}
          onDone={() => pushToTalkToggleRef.current()}
          onCancel={() => pushToTalkCancelRef.current()}
        />
      ) : null}
      <ChatAuxDialogs
        dialogsRef={chatAuxDialogsRef}
        activeThreadKey={activeThreadKey}
        activeThreadRef={activeThreadRef}
        activeThreadEnvironmentId={activeThread.environmentId}
        activeThreadId={activeThread.id}
        isServerThread={isServerThread}
        isPhonePortraitViewport={isPhonePortraitViewport}
        branchRestoreTargetName={localCheckoutBranchMismatch?.threadBranch ?? null}
        onConfirmBranchRestore={() => {
          void handleSwitchCheckoutToThread();
        }}
        onApplyImageMarkup={applyImageMarkup}
        onArtifactRequested={(detail) => openArtifactSurface({ summary: detail })}
      />
    </div>
  );

  return (
    <ExpandedImagePreviewProvider
      fullScreenMobile={isPhonePortraitViewport}
      onOpen={onExpandTimelineImage}
    >
      {activeThreadRef && isPreviewSupportedInRuntime() ? (
        <PreviewSessionHydrator threadRef={activeThreadRef} />
      ) : null}
      {activeThreadRef ? (
        <PreviewDownloadDirectorySync
          environmentId={activeThreadRef.environmentId}
          threadId={activeThreadRef.threadId}
          projectId={activeThread?.projectId}
          browserProfileThreadId={activeThread?.browserProfileThreadId}
          cwd={gitStatusCwd}
        />
      ) : null}
      {chatLayout}
    </ExpandedImagePreviewProvider>
  );
}

interface ChatSwitchState {
  readonly targetEnvironmentId: EnvironmentId;
  readonly targetThreadId: ThreadId;
  readonly targetKey: string;
  readonly targetRouteKind: ChatViewProps["routeKind"];
  readonly exitingRef: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly key: string;
  } | null;
  readonly phase: ChatLoadTransitionPhase;
  readonly expired: boolean;
  readonly transitionId: number;
}

function ChatViewWithTransition(props: ChatViewProps) {
  useLayoutEffect(() => {
    markStartupChatMounted();
  }, []);
  const incomingKey = scopedThreadKey(scopeThreadRef(props.environmentId, props.threadId));
  const [switchState, setSwitchState] = useState<ChatSwitchState>(() => ({
    targetEnvironmentId: props.environmentId,
    targetThreadId: props.threadId,
    targetKey: incomingKey,
    targetRouteKind: props.routeKind,
    exitingRef: null,
    phase: initialChatLoadPhase(
      props.routeKind === "server" && props.skipInitialLoadTransition !== true,
    ),
    expired: false,
    transitionId: 1,
  }));

  let activeSwitchState = switchState;
  if (incomingKey !== switchState.targetKey || props.routeKind !== switchState.targetRouteKind) {
    if (incomingKey === switchState.targetKey) {
      // Same thread promoting between draft and server keeps the visible timeline intact.
      activeSwitchState = {
        ...switchState,
        targetRouteKind: props.routeKind,
        exitingRef: null,
        phase: "visible",
        expired: false,
      };
    } else if (
      props.routeKind === "server" &&
      switchState.phase === "fading-out" &&
      switchState.exitingRef?.key === incomingKey
    ) {
      // Switching back to the thread currently fading out cancels the exit cleanly.
      activeSwitchState = {
        targetEnvironmentId: props.environmentId,
        targetThreadId: props.threadId,
        targetKey: incomingKey,
        targetRouteKind: "server",
        exitingRef: null,
        phase: "visible",
        expired: false,
        transitionId: switchState.transitionId + 1,
      };
    } else if (props.routeKind === "draft") {
      activeSwitchState = {
        targetEnvironmentId: props.environmentId,
        targetThreadId: props.threadId,
        targetKey: incomingKey,
        targetRouteKind: "draft",
        exitingRef: null,
        phase: "visible",
        expired: false,
        transitionId: switchState.transitionId + 1,
      };
    } else {
      const animateExit =
        switchState.targetRouteKind === "server" &&
        (switchState.phase === "visible" ||
          switchState.phase === "loading-indicator" ||
          switchState.phase === "indicator-fading-out") &&
        !prefersReducedMotion();
      const nextPhase = transitionChatLoadPhase(switchState.phase, {
        type: "switch",
        enabled: true,
        animateExit,
      });
      activeSwitchState = {
        targetEnvironmentId: props.environmentId,
        targetThreadId: props.threadId,
        targetKey: incomingKey,
        targetRouteKind: "server",
        exitingRef:
          nextPhase === "fading-out" && switchState.phase === "visible"
            ? {
                environmentId: switchState.targetEnvironmentId,
                threadId: switchState.targetThreadId,
                key: switchState.targetKey,
              }
            : null,
        phase: nextPhase,
        expired: false,
        transitionId: switchState.transitionId + 1,
      };
    }
    setSwitchState(activeSwitchState);
  }

  const awaitingBootstrap = props.routeKind === "server" && props.awaitingBootstrap === true;
  const transitionId = activeSwitchState.transitionId;
  const isFadingOut = activeSwitchState.phase === "fading-out";
  const isIndicatorFadingOut = activeSwitchState.phase === "indicator-fading-out";
  const fadeOutDurationMs =
    activeSwitchState.exitingRef !== null ? CHAT_LOAD_FADE_OUT_MS : CHAT_LOAD_INDICATOR_FADE_OUT_MS;
  const transitionActive =
    activeSwitchState.targetRouteKind === "server" && activeSwitchState.phase !== "visible";

  // Complete the brief fade-out of the previous chat or indicator before settling the next chat.
  useEffect(() => {
    if (!isFadingOut) return;
    const fadeOutTimer = globalThis.setTimeout(() => {
      setSwitchState((current) => {
        if (current.transitionId !== transitionId || current.phase !== "fading-out") {
          return current;
        }
        return {
          ...current,
          exitingRef: null,
          phase: transitionChatLoadPhase(current.phase, { type: "fade-out-complete" }),
        };
      });
    }, fadeOutDurationMs);
    return () => globalThis.clearTimeout(fadeOutTimer);
  }, [fadeOutDurationMs, isFadingOut, transitionId]);

  // Let "Loading chat" finish fading out to clean blank before fading the settled chat in.
  useEffect(() => {
    if (!isIndicatorFadingOut) return;
    const indicatorFadeOutTimer = globalThis.setTimeout(() => {
      setSwitchState((current) => {
        if (current.transitionId !== transitionId || current.phase !== "indicator-fading-out") {
          return current;
        }
        return {
          ...current,
          exitingRef: null,
          phase: transitionChatLoadPhase(current.phase, { type: "indicator-fade-out-complete" }),
        };
      });
    }, CHAT_LOAD_INDICATOR_FADE_OUT_MS);
    return () => globalThis.clearTimeout(indicatorFadeOutTimer);
  }, [isIndicatorFadingOut, transitionId]);

  // Run the 1s delayed indicator across the entire active transition.
  useEffect(() => {
    if (!transitionActive) return;
    const indicatorTimer = globalThis.setTimeout(() => {
      setSwitchState((current) => {
        if (current.transitionId !== transitionId) return current;
        const nextPhase = transitionChatLoadPhase(current.phase, {
          type: "indicator-delay-elapsed",
        });
        return nextPhase === current.phase ? current : { ...current, phase: nextPhase };
      });
    }, CHAT_LOAD_INDICATOR_DELAY_MS);
    return () => {
      globalThis.clearTimeout(indicatorTimer);
    };
  }, [transitionActive, transitionId]);

  // Run the 5s hard expiration only once the environment bootstrap snapshot has arrived,
  // so a slow initial connection does not prematurely drop to NoActiveThreadState.
  useEffect(() => {
    if (!transitionActive || awaitingBootstrap) return;
    const expirationTimer = globalThis.setTimeout(() => {
      setSwitchState((current) => {
        if (current.transitionId !== transitionId || current.phase === "visible") {
          return current;
        }
        return {
          ...current,
          exitingRef: null,
          phase: transitionChatLoadPhase(current.phase, {
            type: "expired",
            animateIndicatorExit: !prefersReducedMotion(),
          }),
          expired: true,
        };
      });
    }, CHAT_LOAD_EXPIRATION_MS);
    return () => {
      globalThis.clearTimeout(expirationTimer);
    };
  }, [awaitingBootstrap, transitionActive, transitionId]);

  const handleChatTransitionSettle = useCallback((settledThreadKey: string) => {
    setSwitchState((current) => {
      if (current.targetKey !== settledThreadKey) {
        return current;
      }
      const nextPhase = transitionChatLoadPhase(current.phase, {
        type: "settled",
        animateIndicatorExit: !prefersReducedMotion(),
      });
      if (nextPhase === current.phase) {
        return current;
      }
      return {
        ...current,
        exitingRef: null,
        phase: nextPhase,
        expired: false,
      };
    });
  }, []);

  let displayedProps: ChatViewProps = props;
  if (
    activeSwitchState.phase === "fading-out" &&
    activeSwitchState.exitingRef !== null &&
    props.routeKind === "server"
  ) {
    const { artifactId: _artifactId, ...exitingBaseProps } = props;
    displayedProps = {
      ...exitingBaseProps,
      environmentId: activeSwitchState.exitingRef.environmentId,
      threadId: activeSwitchState.exitingRef.threadId,
      routeKind: "server",
      threadSyncPhase: null,
      awaitingBootstrap: false,
    };
  }

  return (
    <ChatViewContent
      {...displayedProps}
      chatTransitionPhase={activeSwitchState.phase}
      chatTransitionExpired={activeSwitchState.expired}
      onChatTransitionSettle={handleChatTransitionSettle}
    />
  );
}

export default function ChatView(props: ChatViewProps) {
  return (
    <DiffWorkerPoolProvider>
      <ChatViewWithTransition {...props} />
    </DiffWorkerPoolProvider>
  );
}
