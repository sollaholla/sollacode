import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  AuthVmOperateScope,
  ORCHESTRATION_WS_METHODS,
  type AuthEnvironmentScope,
  type ClientOrchestrationCommand,
  type OrchestrationCommand,
  type ServerSettingsPatch,
  type VibeBoardUpdateInput,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import type * as RpcGroup from "effect/unstable/rpc/RpcGroup";

type WsRpcMethod = RpcGroup.Rpcs<typeof WsRpcGroup>["_tag"];

/**
 * Keep authorization coverage coupled to the RPC group itself. Adding an RPC to
 * `WsRpcGroup` without choosing a scope is a type error instead of a production
 * runtime failure.
 */
export const RPC_REQUIRED_SCOPES = {
  [WS_METHODS.webPushStatus]: AuthVmOperateScope,
  [WS_METHODS.webPushSubscribe]: AuthVmOperateScope,
  [WS_METHODS.webPushUnsubscribe]: AuthVmOperateScope,
  [WS_METHODS.webPushTest]: AuthVmOperateScope,
  [ORCHESTRATION_WS_METHODS.dispatchCommand]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_WS_METHODS.getTurnDiff]: AuthOrchestrationReadScope,
  [ORCHESTRATION_WS_METHODS.getFullThreadDiff]: AuthOrchestrationReadScope,
  [ORCHESTRATION_WS_METHODS.searchThreads]: AuthOrchestrationReadScope,
  [ORCHESTRATION_WS_METHODS.getProjectStatistics]: AuthOrchestrationReadScope,
  [ORCHESTRATION_WS_METHODS.subscribeProjectFolders]: AuthOrchestrationReadScope,
  [ORCHESTRATION_WS_METHODS.measureProjectFolders]: AuthOrchestrationReadScope,
  [ORCHESTRATION_WS_METHODS.subscribeShell]: AuthOrchestrationReadScope,
  [ORCHESTRATION_WS_METHODS.getArchivedShellSnapshot]: AuthOrchestrationReadScope,
  [ORCHESTRATION_WS_METHODS.deleteArchivedThreads]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_WS_METHODS.resumePausedThreads]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_WS_METHODS.stopResumingThreads]: AuthOrchestrationOperateScope,
  [ORCHESTRATION_WS_METHODS.subscribeThread]: AuthOrchestrationReadScope,
  [WS_METHODS.serverProbe]: AuthOrchestrationReadScope,
  [WS_METHODS.serverGetConfig]: AuthOrchestrationReadScope,
  [WS_METHODS.serverRefreshProviders]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverCheckCodexResetFeed]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverConsumeProviderUsageReset]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverForgetProviderPastAccount]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverImportProviderAccountHistory]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverStartProviderAccountSwitch]: AuthTerminalOperateScope,
  [WS_METHODS.serverLegacyStartProviderAccountSwitch]: AuthTerminalOperateScope,
  [WS_METHODS.serverCreateClaudeAccount]: AuthTerminalOperateScope,
  [WS_METHODS.serverGetProviderAccountSwitch]: AuthTerminalOperateScope,
  [WS_METHODS.serverOpenProviderAccountSwitchAuthLink]: AuthTerminalOperateScope,
  [WS_METHODS.serverSubmitProviderAccountSwitchCode]: AuthTerminalOperateScope,
  [WS_METHODS.serverCancelProviderAccountSwitch]: AuthTerminalOperateScope,
  [WS_METHODS.serverUpdateProvider]: AuthTerminalOperateScope,
  [WS_METHODS.serverUpdateServer]: AuthAccessWriteScope,
  [WS_METHODS.serverUpsertKeybinding]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverRemoveKeybinding]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverGetSettings]: AuthOrchestrationReadScope,
  [WS_METHODS.serverUpdateSettings]: AuthOrchestrationOperateScope,
  [WS_METHODS.voiceTranscriptCorrect]: AuthOrchestrationOperateScope,
  [WS_METHODS.composerFollowUpSuggestion]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverDiscoverSourceControl]: AuthOrchestrationReadScope,
  [WS_METHODS.serverGetTraceDiagnostics]: AuthOrchestrationReadScope,
  [WS_METHODS.serverGetSharedUsage]: AuthOrchestrationReadScope,
  [WS_METHODS.serverResetSharedUsage]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverGetProcessDiagnostics]: AuthOrchestrationReadScope,
  [WS_METHODS.serverGetProcessResourceHistory]: AuthOrchestrationReadScope,
  [WS_METHODS.serverGetResourceTelemetryHistory]: AuthOrchestrationReadScope,
  [WS_METHODS.serverRetryResourceTelemetry]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverStartStorageCleanup]: AuthTerminalOperateScope,
  [WS_METHODS.serverAskChatsToCleanStorage]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverProjectStorage]: AuthTerminalOperateScope,
  [WS_METHODS.serverGetDatabaseStorage]: AuthOrchestrationReadScope,
  // Answers `noAccess`, and never looks at the folder, without terminal access.
  [WS_METHODS.serverGetBackupWorktreesStatus]: AuthOrchestrationReadScope,
  // Answers `noAccess`, and never reads native home files, without terminal access.
  [WS_METHODS.serverGetGlobalStandingRulesStatus]: AuthOrchestrationReadScope,
  [WS_METHODS.serverImportGlobalStandingRules]: AuthTerminalOperateScope,
  [WS_METHODS.serverPreviewChatHistoryCleanup]: AuthOrchestrationReadScope,
  [WS_METHODS.serverDeleteChatHistory]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverScheduleDatabaseCompaction]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverCancelDatabaseCompaction]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverReclaimDatabaseSpace]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverStartHostRepair]: AuthTerminalOperateScope,
  [WS_METHODS.serverSignalProcess]: AuthTerminalOperateScope,
  [WS_METHODS.serverReportClientActivity]: AuthOrchestrationReadScope,
  [WS_METHODS.serverReportHostPowerState]: AuthOrchestrationOperateScope,
  [WS_METHODS.serverGetBackgroundPolicy]: AuthOrchestrationReadScope,
  [WS_METHODS.sourceControlLookupRepository]: AuthOrchestrationReadScope,
  [WS_METHODS.sourceControlCloneRepository]: AuthTerminalOperateScope,
  [WS_METHODS.sourceControlPublishRepository]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectsCheckWorkspaceRoot]: AuthOrchestrationReadScope,
  [WS_METHODS.projectsCheckFolderRemoval]: AuthOrchestrationReadScope,
  [WS_METHODS.projectsRemoveWithFolder]: AuthTerminalOperateScope,
  [WS_METHODS.projectsListEntries]: AuthOrchestrationReadScope,
  [WS_METHODS.projectsReadFile]: AuthOrchestrationReadScope,
  [WS_METHODS.projectsSearchContents]: AuthOrchestrationReadScope,
  [WS_METHODS.projectsSearchEntries]: AuthOrchestrationReadScope,
  [WS_METHODS.projectsWriteFile]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectsCreateDirectory]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectsRenameEntry]: AuthOrchestrationOperateScope,
  [WS_METHODS.projectsDeleteEntry]: AuthOrchestrationOperateScope,
  [WS_METHODS.shellOpenInEditor]: AuthOrchestrationOperateScope,
  [WS_METHODS.shellInspectExecutable]: AuthOrchestrationReadScope,
  [WS_METHODS.shellRunExecutable]: AuthTerminalOperateScope,
  [WS_METHODS.filesystemBrowse]: AuthOrchestrationOperateScope,
  [WS_METHODS.filesystemPathsExist]: AuthOrchestrationReadScope,
  [WS_METHODS.assetsCreateUrl]: AuthOrchestrationReadScope,
  [WS_METHODS.threadArtifactsList]: AuthOrchestrationReadScope,
  [WS_METHODS.threadArtifactsGet]: AuthOrchestrationReadScope,
  [WS_METHODS.threadArtifactsRequest]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadArtifactsRequestRevision]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadArtifactsCancelRequest]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadArtifactsArchive]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadArtifactsRestore]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadArtifactsDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.threadArtifactsSubscribe]: AuthOrchestrationReadScope,
  [WS_METHODS.subscribeVcsStatus]: AuthOrchestrationReadScope,
  [WS_METHODS.subscribeResourceTelemetry]: AuthOrchestrationReadScope,
  [WS_METHODS.vcsRefreshStatus]: AuthOrchestrationReadScope,
  [WS_METHODS.vcsPull]: AuthOrchestrationOperateScope,
  [WS_METHODS.gitRunStackedAction]: AuthOrchestrationOperateScope,
  [WS_METHODS.gitResolvePullRequest]: AuthOrchestrationOperateScope,
  [WS_METHODS.gitPreparePullRequestThread]: AuthOrchestrationOperateScope,
  [WS_METHODS.vcsListRefs]: AuthOrchestrationReadScope,
  [WS_METHODS.vcsCreateWorktree]: AuthOrchestrationOperateScope,
  [WS_METHODS.vcsRemoveWorktree]: AuthOrchestrationOperateScope,
  [WS_METHODS.vcsCreateRef]: AuthOrchestrationOperateScope,
  [WS_METHODS.vcsSwitchRef]: AuthOrchestrationOperateScope,
  [WS_METHODS.vcsDiscardFile]: AuthOrchestrationOperateScope,
  [WS_METHODS.vcsInit]: AuthOrchestrationOperateScope,
  [WS_METHODS.reviewGetDiffPreview]: AuthOrchestrationReadScope,
  [WS_METHODS.codeGitBlame]: AuthOrchestrationReadScope,
  [WS_METHODS.codeGitFileHistory]: AuthOrchestrationReadScope,
  [WS_METHODS.codeGitRevisionDiff]: AuthOrchestrationReadScope,
  [WS_METHODS.codeGitWorkingDiffMarkers]: AuthOrchestrationReadScope,
  [WS_METHODS.codeLspStatus]: AuthOrchestrationReadScope,
  [WS_METHODS.codeLspSyncDocument]: AuthOrchestrationOperateScope,
  [WS_METHODS.codeLspComplete]: AuthOrchestrationOperateScope,
  [WS_METHODS.codeLspHover]: AuthOrchestrationOperateScope,
  [WS_METHODS.codeLspDefinition]: AuthOrchestrationOperateScope,
  [WS_METHODS.codeDebugDetectConfigs]: AuthOrchestrationReadScope,
  [WS_METHODS.codeDebugStart]: AuthTerminalOperateScope,
  [WS_METHODS.codeDebugControl]: AuthTerminalOperateScope,
  [WS_METHODS.codeDebugSetBreakpoints]: AuthTerminalOperateScope,
  [WS_METHODS.codeDebugEvaluate]: AuthTerminalOperateScope,
  [WS_METHODS.codeDebugGetState]: AuthTerminalOperateScope,
  [WS_METHODS.terminalOpen]: AuthTerminalOperateScope,
  [WS_METHODS.terminalAttach]: AuthTerminalOperateScope,
  [WS_METHODS.terminalList]: AuthTerminalOperateScope,
  [WS_METHODS.terminalRead]: AuthTerminalOperateScope,
  [WS_METHODS.terminalWrite]: AuthTerminalOperateScope,
  [WS_METHODS.terminalResize]: AuthTerminalOperateScope,
  [WS_METHODS.terminalClear]: AuthTerminalOperateScope,
  [WS_METHODS.terminalRestart]: AuthTerminalOperateScope,
  [WS_METHODS.terminalClose]: AuthTerminalOperateScope,
  [WS_METHODS.terminalGetLayout]: AuthTerminalOperateScope,
  [WS_METHODS.terminalSetLayout]: AuthTerminalOperateScope,
  [WS_METHODS.subscribeTerminalEvents]: AuthTerminalOperateScope,
  [WS_METHODS.subscribeTerminalMetadata]: AuthTerminalOperateScope,
  [WS_METHODS.subscribeTerminalLayouts]: AuthTerminalOperateScope,
  [WS_METHODS.previewOpen]: AuthOrchestrationOperateScope,
  [WS_METHODS.previewNavigate]: AuthTerminalOperateScope,
  [WS_METHODS.previewResize]: AuthOrchestrationOperateScope,
  [WS_METHODS.previewRefresh]: AuthOrchestrationOperateScope,
  [WS_METHODS.previewClose]: AuthOrchestrationOperateScope,
  [WS_METHODS.previewList]: AuthOrchestrationReadScope,
  // Stopping a listener ends a process on the host, like closing a terminal.
  [WS_METHODS.previewStopLocalServer]: AuthTerminalOperateScope,
  [WS_METHODS.previewRemoteSnapshot]: AuthOrchestrationReadScope,
  [WS_METHODS.previewRemoteInput]: AuthTerminalOperateScope,
  [WS_METHODS.previewMediaWatch]: AuthOrchestrationReadScope,
  [WS_METHODS.previewMediaTicket]: AuthOrchestrationReadScope,
  [WS_METHODS.previewHostMediaTicket]: AuthOrchestrationOperateScope,
  [WS_METHODS.previewRemoteFrames]: AuthOrchestrationReadScope,
  [WS_METHODS.previewRemoteFramePublish]: AuthOrchestrationOperateScope,
  [WS_METHODS.previewTabAudioWatch]: AuthOrchestrationReadScope,
  [WS_METHODS.previewTabAudioPublish]: AuthOrchestrationOperateScope,
  [WS_METHODS.previewTabAudioReport]: AuthOrchestrationReadScope,
  [WS_METHODS.previewReportStatus]: AuthOrchestrationOperateScope,
  [WS_METHODS.previewReportActivity]: AuthOrchestrationOperateScope,
  [WS_METHODS.previewAutomationConnect]: AuthOrchestrationOperateScope,
  [WS_METHODS.previewAutomationRespond]: AuthOrchestrationOperateScope,
  [WS_METHODS.previewAutomationFocusHost]: AuthOrchestrationOperateScope,
  // Vault, browser account, and passkey RPCs carry host-operator trust
  // (the same boundary as hostApprovalRespond and remoteControlSendInput) so
  // read-only and chat-only pairings cannot inspect or mutate them, while
  // standard paired owner devices (mobile QuickConnect / LAN) can seamlessly
  // answer in-chat credential prompts and manage Settings -> Accounts without
  // holding access:write (credential minting / self-update). Saved secrets
  // remain strictly write-only and never leave the desktop host.
  [WS_METHODS.previewCredentialsList]: AuthTerminalOperateScope,
  [WS_METHODS.previewCredentialsSave]: AuthTerminalOperateScope,
  [WS_METHODS.previewCredentialsRemove]: AuthTerminalOperateScope,
  [WS_METHODS.previewAccountsSnapshot]: AuthTerminalOperateScope,
  [WS_METHODS.previewAccountsSignOut]: AuthTerminalOperateScope,
  [WS_METHODS.previewAccountsLink]: AuthTerminalOperateScope,
  [WS_METHODS.previewPasskeysSnapshot]: AuthTerminalOperateScope,
  [WS_METHODS.previewPasskeysSetSite]: AuthTerminalOperateScope,
  [WS_METHODS.previewPasskeysRemove]: AuthTerminalOperateScope,
  [WS_METHODS.devicesList]: AuthOrchestrationReadScope,
  [WS_METHODS.devicesCatalog]: AuthOrchestrationReadScope,
  [WS_METHODS.devicesCreate]: AuthOrchestrationOperateScope,
  [WS_METHODS.devicesDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.devicesSetPower]: AuthOrchestrationOperateScope,
  [WS_METHODS.devicesView]: AuthOrchestrationOperateScope,
  [WS_METHODS.remoteControlHostConnect]: AuthOrchestrationOperateScope,
  [WS_METHODS.remoteControlHostRespond]: AuthOrchestrationOperateScope,
  [WS_METHODS.remoteControlHostPublishFrame]: AuthOrchestrationOperateScope,
  [WS_METHODS.remoteControlHostPublishVideoChunk]: AuthOrchestrationOperateScope,
  [WS_METHODS.remoteControlHostEnd]: AuthOrchestrationOperateScope,
  [WS_METHODS.remoteControlHostReportStatus]: AuthOrchestrationOperateScope,
  [WS_METHODS.remoteControlHostAcknowledgeInput]: AuthOrchestrationOperateScope,
  [WS_METHODS.remoteControlRequestAccess]: AuthOrchestrationOperateScope,
  [WS_METHODS.remoteControlWatch]: AuthOrchestrationOperateScope,
  [WS_METHODS.remoteControlSendInput]: AuthTerminalOperateScope,
  [WS_METHODS.remoteControlCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.remoteControlMediaTicket]: AuthOrchestrationOperateScope,
  [WS_METHODS.remoteControlHostMediaTicket]: AuthOrchestrationOperateScope,
  [WS_METHODS.remoteControlHostReportPointer]: AuthOrchestrationOperateScope,
  [WS_METHODS.hostApprovalSubscribe]: AuthOrchestrationReadScope,
  [WS_METHODS.hostApprovalRequest]: AuthOrchestrationOperateScope,
  [WS_METHODS.hostApprovalRespond]: AuthTerminalOperateScope,
  [WS_METHODS.hostApprovalCancel]: AuthOrchestrationOperateScope,
  [WS_METHODS.vmAgentCreate]: AuthVmOperateScope,
  [WS_METHODS.vmAgentBuilderOpen]: AuthVmOperateScope,
  [WS_METHODS.vmAgentDelete]: AuthVmOperateScope,
  [WS_METHODS.vmAgentStart]: AuthVmOperateScope,
  [WS_METHODS.vmAgentStop]: AuthVmOperateScope,
  [WS_METHODS.vmAgentVoiceSet]: AuthVmOperateScope,
  [WS_METHODS.messagesGet]: AuthVmOperateScope,
  [WS_METHODS.messagesConnect]: AuthVmOperateScope,
  [WS_METHODS.messagesRulesSet]: AuthVmOperateScope,
  [WS_METHODS.messagesAgentSet]: AuthVmOperateScope,
  [WS_METHODS.messagesRemoteAgentSet]: AuthVmOperateScope,
  [WS_METHODS.messagesOpenPrivacySettings]: AuthVmOperateScope,
  [WS_METHODS.messagesConversations]: AuthVmOperateScope,
  [WS_METHODS.messagesSendTest]: AuthVmOperateScope,
  [WS_METHODS.messagesInboxSet]: AuthVmOperateScope,
  [WS_METHODS.messagesContactsApprovalModeSet]: AuthVmOperateScope,
  [WS_METHODS.vmAgentRename]: AuthVmOperateScope,
  [WS_METHODS.vmAgentSubscribe]: AuthVmOperateScope,
  [WS_METHODS.vmAgentWorkspaceSubscribe]: AuthVmOperateScope,
  [WS_METHODS.vmAgentRulesGet]: AuthVmOperateScope,
  [WS_METHODS.vmAgentRulesUpdate]: AuthVmOperateScope,
  [WS_METHODS.vmAgentAttentionSubscribe]: AuthVmOperateScope,
  [WS_METHODS.vmAgentInboxPage]: AuthVmOperateScope,
  [WS_METHODS.agentModeAutoAnswersSubscribe]: AuthOrchestrationReadScope,
  [WS_METHODS.agentModeAutoAnswerHold]: AuthOrchestrationOperateScope,
  [WS_METHODS.vmAgentTaskCreate]: AuthVmOperateScope,
  [WS_METHODS.vmAgentTaskUpdate]: AuthVmOperateScope,
  [WS_METHODS.vmAgentTaskDelete]: AuthVmOperateScope,
  [WS_METHODS.vmAgentTaskRunNow]: AuthVmOperateScope,
  [WS_METHODS.vmAgentTaskGeneratePrompt]: AuthVmOperateScope,
  [WS_METHODS.vmAgentNotificationMarkRead]: AuthVmOperateScope,
  [WS_METHODS.vmAgentNotificationUpdate]: AuthVmOperateScope,
  [WS_METHODS.vmAgentNotificationDismissAll]: AuthVmOperateScope,
  [WS_METHODS.vmAgentBlockerResolve]: AuthVmOperateScope,
  [WS_METHODS.vmAgentCallsSubscribe]: AuthVmOperateScope,
  [WS_METHODS.vmAgentCallPlace]: AuthVmOperateScope,
  [WS_METHODS.vmAgentCallDecline]: AuthVmOperateScope,
  [WS_METHODS.vmAgentCallReply]: AuthVmOperateScope,
  [WS_METHODS.vmAgentCallEnd]: AuthVmOperateScope,
  [WS_METHODS.vmAgentCallRoster]: AuthVmOperateScope,
  [WS_METHODS.vmAgentCallAddParticipant]: AuthVmOperateScope,
  [WS_METHODS.vmAgentCallRemoveParticipant]: AuthVmOperateScope,
  [WS_METHODS.vmAgentNotificationPreferencesUpdate]: AuthVmOperateScope,
  [WS_METHODS.vmAgentCollaborationSubscribe]: AuthVmOperateScope,
  [WS_METHODS.vmAgentCollaborationGet]: AuthVmOperateScope,
  [WS_METHODS.vmAgentCollaborationSendMessage]: AuthVmOperateScope,
  [WS_METHODS.vmAgentCollaborationCancel]: AuthVmOperateScope,
  [WS_METHODS.subscribePreviewEvents]: AuthOrchestrationReadScope,
  [WS_METHODS.subscribeDiscoveredLocalServers]: AuthOrchestrationReadScope,
  [WS_METHODS.subscribeServerConfig]: AuthOrchestrationReadScope,
  [WS_METHODS.subscribeServerLifecycle]: AuthOrchestrationReadScope,
  [WS_METHODS.subscribeAuthAccess]: AuthAccessReadScope,
  [WS_METHODS.subscribeBackgroundPolicy]: AuthOrchestrationReadScope,
  [WS_METHODS.subscribeHostVitals]: AuthOrchestrationReadScope,
  [WS_METHODS.subscribeAppUpdate]: AuthOrchestrationReadScope,
  // Installing replaces and restarts the host's app, so it stays with the host's own desktop app.
  [WS_METHODS.appUpdateCommand]: AuthAccessWriteScope,
  // Publishing hands the host credentials for other machines, so only an
  // administrative client (the host's own desktop app) may do it.
  [WS_METHODS.relayedEnvironmentsPublish]: AuthAccessWriteScope,
  [WS_METHODS.subscribeRelayedEnvironments]: AuthOrchestrationReadScope,
  [WS_METHODS.vibeOverviewSubscribe]: AuthOrchestrationReadScope,
  [WS_METHODS.vibeBoardSubscribe]: AuthOrchestrationReadScope,
  [WS_METHODS.vibeItemImages]: AuthOrchestrationReadScope,
  [WS_METHODS.vibeItemImagesSubscribe]: AuthOrchestrationReadScope,
  // Durable verification jobs launch and control host commands in an item's
  // checkout, so they share the host-operator trust boundary (`terminal:operate`)
  // with `shellRunExecutable`, `serverSignalProcess`, and `terminalOpen`. That
  // keeps read-only and chat-only pairings out while letting standard paired
  // owner devices (mobile QuickConnect, LAN, and relayed remote desktops)
  // inspect and manage durable jobs without holding `access:write` (credential
  // minting / self-update).
  [WS_METHODS.vibeDurableJobs]: AuthTerminalOperateScope,
  [WS_METHODS.vibeItemDetail]: AuthOrchestrationReadScope,
  [WS_METHODS.vibeClearDone]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeSetWorktreeRetention]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeCleanupStorage]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeRepositorySuggestions]: AuthOrchestrationReadScope,
  [WS_METHODS.vibeReleasePreview]: AuthOrchestrationReadScope,
  // Board changes start, stop and steer agent chats in the project, the same
  // reach as dispatching orchestration commands.
  [WS_METHODS.vibeBoardUpdate]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeBoardSteer]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeItemCreate]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeItemUpdate]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeItemMove]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeItemDelete]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeItemResetPreview]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeItemReset]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeItemCancelMerge]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeReviewerEditDiff]: AuthOrchestrationReadScope,
  [WS_METHODS.vibeReviewerEditDecision]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeItemRetry]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeItemSwitchPausedModel]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeItemRequeue]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeItemAccept]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeItemAttest]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeItemStart]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeItemHoldDecision]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeItemSteer]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeAutoIntake]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeAutoIntakeSteer]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeAutoIntakeRetry]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeAutoIntakeDismiss]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeTagRename]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeReleaseShip]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeReleaseAcknowledgeDeployFailure]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeReleaseMarkDeployed]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeReleaseResumeDeploy]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeReleaseStopPausedDeploy]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeReleaseReject]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeReleaseHistorySubscribe]: AuthOrchestrationReadScope,
  [WS_METHODS.vibeReleaseDeployAttempts]: AuthOrchestrationReadScope,
  [WS_METHODS.vibeReleaseDeploy]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeClearInterruptHold]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeResourceLeaseRevoke]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeItemClearMergeWait]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeItemSetMergeAfter]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeItemLiftMergeAfter]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeItemSetContainedIn]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeItemSetMergeGroup]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeItemClearMergeGroup]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeItemMergeAnyway]: AuthOrchestrationOperateScope,
  [WS_METHODS.vibeItemContinueAnyway]: AuthOrchestrationOperateScope,
} as const satisfies Readonly<Record<WsRpcMethod, AuthEnvironmentScope>>;

const PRIVILEGED_PROVIDER_PATCH_KEYS = new Set<string>([
  "binaryPath",
  "homePath",
  "shadowHomePath",
  "launchArgs",
  "serverUrl",
  "serverPassword",
  "apiEndpoint",
  "trustWorkspace",
]);

const PRIVILEGED_ORCHESTRATOR_PATCH_KEYS = new Set<string>([
  "apiKey",
  "openAiApiKey",
  "xaiApiKey",
  "enabled",
  "authority",
  "confirmDestructiveActions",
]);

/**
 * Settings patches that alter host process execution, provider environments,
 * secret/key storage, autonomous approval policy, or remote security boundaries
 * require `terminal:operate` so a restricted `orchestration:operate` token
 * cannot escalate to host RCE or unattended privileged execution.
 */
export function serverSettingsPatchRequiresTerminalScope(patch: ServerSettingsPatch): boolean {
  if (
    patch.providerInstances !== undefined ||
    patch.providerInstanceChanges !== undefined ||
    patch.providerApiKeyAccountAction !== undefined ||
    patch.threadModelPolicies !== undefined ||
    patch.archivedThreadAutoDelete !== undefined ||
    patch.attachmentRetentionHours !== undefined ||
    patch.sourceControlWritingStyle !== undefined ||
    patch.globalStandingRules !== undefined ||
    patch.remoteElevationApproval !== undefined ||
    patch.passkeyApprovalRequired !== undefined ||
    patch.shareConnectedComputers !== undefined ||
    patch.observability !== undefined ||
    patch.addProjectBaseDirectory !== undefined ||
    patch.backupWorktreesDir !== undefined ||
    patch.backupWorktreesEnabled !== undefined ||
    patch.backupWorktreesBelowGb !== undefined ||
    patch.agentModeAnswers !== undefined ||
    patch.agentModeAutoShip !== undefined ||
    patch.startChatsInAgentMode !== undefined
  ) {
    return true;
  }
  if (patch.orchestrator !== undefined) {
    for (const key of Object.keys(patch.orchestrator)) {
      if (PRIVILEGED_ORCHESTRATOR_PATCH_KEYS.has(key)) {
        return true;
      }
    }
  }
  if (patch.providers !== undefined) {
    for (const providerPatch of Object.values(patch.providers)) {
      if (!providerPatch || typeof providerPatch !== "object") continue;
      for (const key of Object.keys(providerPatch)) {
        if (PRIVILEGED_PROVIDER_PATCH_KEYS.has(key)) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Choosing where a board's worktrees go lets the server create and authorize a
 * host folder, like the app-wide backup worktrees settings.
 */
export function vibeBoardUpdateRequiresTerminalScope(
  input: Pick<VibeBoardUpdateInput, "worktreesDir" | "worktreeReserveBytes" | "useBackupWorktrees">,
): boolean {
  return (
    input.worktreesDir !== undefined ||
    input.worktreeReserveBytes !== undefined ||
    input.useBackupWorktrees !== undefined
  );
}

/**
 * Orchestration commands that register/retarget host filesystem roots (which
 * expand `WorkspaceAuthorizer` roots), mutate project shell scripts, or run
 * bootstrap setup scripts require `terminal:operate` so a restricted
 * `orchestration:operate` token cannot self-authorize arbitrary host paths or
 * escalate to host RCE.
 */
export function orchestrationCommandRequiresTerminalScope(
  command: ClientOrchestrationCommand | OrchestrationCommand,
): boolean {
  if (command.type === "project.create") {
    return true;
  }
  if (command.type === "project.meta.update") {
    return command.scripts !== undefined || command.workspaceRoot !== undefined;
  }
  if (command.type === "thread.create" || command.type === "thread.meta.update") {
    return command.worktreePath !== undefined && command.worktreePath !== null;
  }
  if (command.type === "thread.turn.start") {
    return (
      "bootstrap" in command &&
      (command.bootstrap?.runSetupScript === true ||
        (command.bootstrap?.createThread?.worktreePath !== undefined &&
          command.bootstrap.createThread.worktreePath !== null))
    );
  }
  return false;
}

/**
 * Opening a host preview tab with an explicit navigation URL crosses the same
 * boundary as `preview.navigate` and therefore requires `terminal:operate`.
 */
export function previewOpenRequiresTerminalScope(input: {
  readonly url?: string | undefined;
}): boolean {
  return input.url !== undefined;
}

export function requiredScopeForRpcMethod(method: string): AuthEnvironmentScope {
  if (!Object.hasOwn(RPC_REQUIRED_SCOPES, method)) {
    throw new Error(`RPC method ${method} has no declared authorization scope.`);
  }
  const requiredScope = RPC_REQUIRED_SCOPES[method as WsRpcMethod];
  if (requiredScope === undefined) {
    throw new Error(`RPC method ${method} has no declared authorization scope.`);
  }
  return requiredScope;
}
