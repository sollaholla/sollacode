import { WebPushLive, WebPushTransport } from "./notifications/WebPush.ts";
import * as BackgroundTaskProcesses from "./backgroundTasks/BackgroundTaskProcesses.ts";
import { WebPushReactorLive } from "./notifications/WebPushReactor.ts";
import { FollowUpSuggestionsLive } from "./composer/FollowUpSuggestions.ts";
import * as PreviewControlNotices from "./preview/ControlNotices.ts";
import * as SpawnedChatNotices from "./spawnedChats/SpawnedChatNotices.ts";
import * as PreviewControlRelease from "./preview/ControlRelease.ts";
import * as PreviewCredentialRequests from "./preview/CredentialRequests.ts";
import * as PreviewDownloadAttention from "./preview/DownloadAttention.ts";
import * as PreviewExpiry from "./preview/Expiry.ts";
import { OrchestratorLiveLayer } from "./orchestrator/OrchestratorLive.ts";
import * as ThreadHistoryQuery from "./mcp/toolkits/history/ThreadHistoryQuery.ts";
import { VoiceLookupsLayer } from "./voice/VoiceLookups.ts";
import * as AgentCalls from "./vm/AgentCalls.ts";
import { AgentCallLiveLayer } from "./vm/AgentCallLive.ts";
import { AgentCallReactorLive } from "./vm/AgentCallReactor.ts";
import * as AgentMessages from "./messages/AgentMessages.ts";
import { remoteMessagesRouteLayer } from "./messages/remoteMessagesRoute.ts";
import { remoteMessagesHistoryLayer } from "./messages/RemoteMessagesHistory.ts";
import * as AgentContacts from "./messages/ContactsHost.ts";
import { AppUpdateResumeLive } from "./appUpdate/AppUpdateResume.ts";
import { AgentModeAutoAnswersLive } from "./agentMode/AgentModeAnswerReactor.ts";
import { EnvironmentHttpApi } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/unstable/http";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";

import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "./background/HostPowerMonitor.ts";
import * as ServerConfig from "./config.ts";
import { answerRequestsWhileStarting } from "./httpStartupResponder.ts";
import * as HttpResponseCompression from "./httpCompression/HttpResponseCompression.ts";
import {
  otlpTracesProxyRouteLayer,
  webPageLifecycleRouteLayer,
  orchestratorRealtimeTokenRouteLayer,
  orchestratorLiveRouteLayer,
  orchestratorRunCommandRouteLayer,
  agentCallRouteLayer,
  orchestratorLookupRouteLayer,
  assetRouteLayer,
  fileViewRouteLayer,
  imageConversionRouteLayer,
  linkPreviewRouteLayer,
  serverEnvironmentHttpApiLayer,
  staticAndDevRouteLayer,
  browserApiCorsLayer,
  httpCompressionLayer,
  httpRequestBodyLimitLayer,
} from "./http.ts";
import { fixPath } from "./os-jank.ts";
import { voiceNoteRuntimeStartupLayer } from "./voiceNoteRuntimeStartup.ts";
import { mediaChannelRouteLayer, websocketRpcRouteLayer } from "./ws.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import { layerConfig as SqlitePersistenceLayerLive } from "./persistence/Layers/Sqlite.ts";
import * as DatabaseCompaction from "./persistence/DatabaseCompaction.ts";
import * as ChatHistoryCleanup from "./persistence/ChatHistoryCleanup.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import { ProviderSessionDirectoryLive } from "./provider/Layers/ProviderSessionDirectory.ts";
import * as ProviderSessionRuntime from "./persistence/ProviderSessionRuntime.ts";
import { ProviderAdapterRegistryLive } from "./provider/Layers/ProviderAdapterRegistry.ts";
import * as ProviderEventLoggers from "./provider/Layers/ProviderEventLoggers.ts";
import { ProjectCheckStoreLive } from "./provider/projectCheckHook.ts";
import { GlobalStandingRulesLive } from "./provider/globalStandingRules.ts";
import { SollaSkillsStoreLive } from "./provider/sollaSkills.ts";
import { ProviderServiceLive } from "./provider/Layers/ProviderService.ts";
import { ProviderSessionReaperLive } from "./provider/Layers/ProviderSessionReaper.ts";
import { RuntimeLeaseRegistryLive } from "./provider/Layers/RuntimeLeaseRegistry.ts";
import * as OpenCodeRuntime from "./provider/opencodeRuntime.ts";
import * as CheckpointDiffQuery from "./checkpointing/CheckpointDiffQuery.ts";
import * as CheckpointStore from "./checkpointing/CheckpointStore.ts";
import * as AzureDevOpsCli from "./sourceControl/AzureDevOpsCli.ts";
import * as BitbucketApi from "./sourceControl/BitbucketApi.ts";
import * as GitHubCli from "./sourceControl/GitHubCli.ts";
import * as GitLabCli from "./sourceControl/GitLabCli.ts";
import * as TextGeneration from "./textGeneration/TextGeneration.ts";
import { ProviderInstanceRegistryHydrationLive } from "./provider/Layers/ProviderInstanceRegistryHydration.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as McpHttpServer from "./mcp/McpHttpServer.ts";
import * as ActionApprovalBroker from "./mcp/toolkits/actionApproval/ActionApprovalBroker.ts";
import * as McpSessionRegistry from "./mcp/McpSessionRegistry.ts";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as DesktopAppUpdater from "./mcp/toolkits/appUpdate/DesktopAppUpdater.ts";
import * as MediaRelay from "./media/MediaRelay.ts";
import * as RemoteControlBroker from "./remoteControl/RemoteControlBroker.ts";
import * as HostApprovalBroker from "./hostApproval/HostApprovalBroker.ts";
import * as HostApprovalAskpass from "./hostApproval/sudoAskpass.ts";
import * as TabAudioRelay from "./preview/TabAudioRelay.ts";
import * as RemoteFrameRelay from "./preview/RemoteFrameRelay.ts";
import * as PreviewMediaBroker from "./preview/PreviewMediaBroker.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as VmManager from "./vm/VmManager.ts";
import * as VmAgentWorkspace from "./vm/VmAgentWorkspace.ts";
import { ScheduledSideChatRetentionLive } from "./vm/ScheduledSideChatRetention.ts";
import { VmAgentTaskSchedulerLive } from "./vm/VmAgentTaskScheduler.ts";
import { VibeStoreLive } from "./persistence/Layers/VibeStore.ts";
import { VibeBoards, VibeBoardsLive } from "./vibe/VibeBoards.ts";
import {
  VibeVerification,
  makeWith as makeVibeVerification,
} from "./vibe/verification/VibeVerification.ts";
import { HostMemoryProbeLive } from "./vibe/hostMemory.ts";
import { VibeSchedulerLive } from "./vibe/VibeScheduler.ts";
import { VmAgentStoreLive } from "./persistence/Layers/VmAgents.ts";
import { PreviewSessionStoreLive } from "./persistence/Layers/PreviewSessions.ts";
import { VmAgentWorkspaceStoreLive } from "./persistence/Layers/VmAgentWorkspaces.ts";
import { VmAgentCollaborationStoreLive } from "./persistence/Layers/VmAgentCollaborations.ts";
import { VmAgentScheduledSideChatStoreLive } from "./persistence/Layers/VmAgentScheduledSideChats.ts";
import { VmAgentCollaborationLive } from "./vm/VmAgentCollaboration.ts";
import * as PortScanner from "./preview/PortScanner.ts";
import * as ProcessRunner from "./processRunner.ts";
import * as GitManager from "./git/GitManager.ts";
import * as Keybindings from "./keybindings.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import { ActivityFullOutputCompressionLive } from "./orchestration/Layers/ActivityFullOutputCompression.ts";
import { ActivityPayloadCompactionLive } from "./orchestration/Layers/ActivityPayloadCompaction.ts";
import { EventStoreRetentionCompactionLive } from "./orchestration/Layers/EventStoreRetentionCompaction.ts";
import { OrchestrationReactorLive } from "./orchestration/Layers/OrchestrationReactor.ts";
import { RuntimeReceiptBusLive } from "./orchestration/Layers/RuntimeReceiptBus.ts";
import { ThreadWorkSchedulerLive } from "./orchestration/Layers/ThreadWorkScheduler.ts";
import { ThreadSubscriptionRegistryLive } from "./orchestration/Layers/ThreadSubscriptionRegistry.ts";
import { ProviderRuntimeIngestionLive } from "./orchestration/Layers/ProviderRuntimeIngestion.ts";
import { ProviderCommandReactorLive } from "./orchestration/Layers/ProviderCommandReactor.ts";
import { CheckpointReactorLive } from "./orchestration/Layers/CheckpointReactor.ts";
import { MessageEraseReactorLive } from "./orchestration/Layers/MessageEraseReactor.ts";
import { ProjectCheckReactorLive } from "./orchestration/Layers/ProjectCheckReactor.ts";
import { ResponseApprovalReactorLive } from "./orchestration/Layers/ResponseApprovalReactor.ts";
import { ThreadDeletionReactorLive } from "./orchestration/Layers/ThreadDeletionReactor.ts";
import { ProviderRegistryLive } from "./provider/Layers/ProviderRegistry.ts";
import { CodexResetFeedWatcherLive } from "./provider/CodexResetFeedWatcher.ts";
import { ProviderNewModelWatcherLive } from "./provider/ProviderNewModelWatcher.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as T3ProjectFileLoader from "./project/T3ProjectFileLoader.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import * as CodeGitService from "./code/CodeGitService.ts";
import * as CodeLspService from "./code/CodeLspService.ts";
import * as CodeDebugService from "./code/CodeDebugService.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "./vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "./vcs/VcsProjectConfig.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as ReviewService from "./review/ReviewService.ts";
import * as SourceControlProviderRegistry from "./sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import * as ProjectSetupScriptRunner from "./project/ProjectSetupScriptRunner.ts";
import { ObservabilityLive } from "./observability/Layers/Observability.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import { authHttpApiLayer, environmentAuthenticatedAuthLayer } from "./auth/http.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServerSelfUpdate from "./service/selfUpdate.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import * as DesktopTelemetryReceiver from "./resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as NativeTelemetryClient from "./resourceTelemetry/NativeTelemetryClient.ts";
import * as ResourceAttribution from "./resourceTelemetry/ResourceAttribution.ts";
import * as ResourceMonitorBinary from "./resourceTelemetry/ResourceMonitorBinary.ts";
import * as HostVitalsMonitor from "./hostVitals/HostVitalsMonitor.ts";
import * as AppUpdateService from "./appUpdate/AppUpdateService.ts";
import * as DeviceManager from "./devices/DeviceManager.ts";
import * as SimulatorAutoView from "./devices/SimulatorAutoView.ts";
import * as AntigravityOrphans from "./provider/antigravityOrphans.ts";
import * as RelayedEnvironments from "./relay/RelayedEnvironments.ts";
import { relayRouteLayer } from "./relay/relayRoute.ts";
import { remoteConsultRouteLayer } from "./mcp/toolkits/consult/remoteRoute.ts";
import {
  connectedDeployRouteLayer,
  VibeConnectedComputersLive,
} from "./vibe/connectedDeploysLive.ts";
import { usageResetNoticeRouteLayer } from "./provider/usageResetNotice.ts";
import * as ImageThumbnails from "./assets/ImageThumbnails.ts";
import * as ProjectFolderRemoval from "./project/ProjectFolderRemoval.ts";
import * as ProjectFolderUsage from "./project/ProjectFolderUsage.ts";
import * as ResourceTelemetry from "./resourceTelemetry/ResourceTelemetry.ts";
import { OrchestrationLayerLive } from "./orchestration/runtimeLayer.ts";
import { IdleCompactionServiceLive } from "./orchestration/IdleCompactionService.ts";
import { PausedThreadResumerLive } from "./orchestration/PausedThreadResumer.ts";
import { ThreadWorkObligationRepositoryLive } from "./persistence/Layers/ThreadWorkObligations.ts";
import {
  clearPersistedServerRuntimeState,
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "./serverRuntimeState.ts";
import { orchestrationHttpApiLayer } from "./orchestration/http.ts";
import * as NetService from "@t3tools/shared/Net";
import { RotatingFileSink } from "@t3tools/shared/logging";
import { disableTailscaleServe, ensureTailscaleServe } from "@t3tools/tailscale";
import * as ThreadArtifactService from "./artifacts/ThreadArtifactService.ts";

// Effect's default preemptive shutdown waits 20s before finalizing request scopes.
// T3's primary transport is long-lived WebSocket RPC, whose Effect scope finalizer
// already closes the websocket gracefully. Do not add an artificial drain before
// those finalizers get a chance to run.
const HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS = 0;
const ResourceAttributionLayerLive = ResourceAttribution.layer;
const ApplicationObservabilityLive = ObservabilityLive.pipe(
  Layer.provideMerge(ResourceAttributionLayerLive),
);

const PtyAdapterLive = Layer.unwrap(
  Effect.gen(function* () {
    if (typeof Bun !== "undefined") {
      const BunPtyAdapter = yield* Effect.promise(() => import("./terminal/BunPtyAdapter.ts"));
      return BunPtyAdapter.layer;
    } else {
      const NodePtyAdapter = yield* Effect.promise(() => import("./terminal/NodePtyAdapter.ts"));
      return NodePtyAdapter.layer;
    }
  }),
);

const ServerSettingsLayerLive = ServerSettings.layer.pipe(Layer.provide(ServerSecretStore.layer));

const NativeTelemetryLayerLive = NativeTelemetryClient.layer.pipe(
  Layer.provide(ResourceMonitorBinary.layer),
);
const DesktopTelemetryReceiverLayerLive = DesktopTelemetryReceiver.layer.pipe(
  Layer.provideMerge(ServerSettingsLayerLive),
);

const ResourceTelemetryLayerLive = ResourceTelemetry.layer.pipe(
  Layer.provideMerge(NativeTelemetryLayerLive),
  Layer.provideMerge(DesktopTelemetryReceiverLayerLive),
);

const HostPowerMonitorLayerLive = HostPowerMonitor.layer.pipe(
  Layer.provide(DesktopTelemetryReceiverLayerLive),
);

const BackgroundLayerLive = BackgroundPolicy.layer.pipe(
  Layer.provide(HostPowerMonitorLayerLive),
  Layer.provideMerge(ServerSettingsLayerLive),
);

const ResourceDiagnosticsLayerLive = Layer.mergeAll(
  ResourceTelemetryLayerLive,
  ProcessDiagnostics.layer.pipe(Layer.provide(ResourceTelemetryLayerLive)),
  ProcessResourceMonitor.layer.pipe(Layer.provide(ResourceTelemetryLayerLive)),
);

const HttpServerLive = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    if (typeof Bun !== "undefined") {
      const [{ DEFAULT_HTTP_MAX_BODY_BYTES }, BunHttpServer] = yield* Effect.all([
        Effect.promise(() => import("./http.ts")),
        Effect.promise(() => import("@effect/platform-bun/BunHttpServer")),
      ]);
      return BunHttpServer.layer({
        port: config.port,
        hostname: config.host ?? "127.0.0.1",
        // Parity with NodeHttpServer's 30s headersTimeout & 32 MiB HTTP body limit.
        // Patched @effect/platform-bun enforces a 32 MiB WebSocket maxPayloadLength
        // globally, while MediaRelay and relay pipeSockets enforce 4 MiB on /ws/media.
        idleTimeout: 30,
        maxRequestBodySize: DEFAULT_HTTP_MAX_BODY_BYTES,
        gracefulShutdownTimeout: HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS,
      });
    } else {
      const [{ layerBoundedNodeHttpServer }, NodeHttp] = yield* Effect.all([
        Effect.promise(() => import("./http/boundedNodeHttpServer.ts")),
        Effect.promise(() => import("node:http")),
      ]);
      const connectionLog = yield* Effect.promise(() =>
        RotatingFileSink.create({
          filePath: config.connectionLogPath,
          maxBytes: 1024 * 1024,
          maxFiles: 3,
        }).catch(() => null),
      );
      return layerBoundedNodeHttpServer(
        () => {
          const httpServer = NodeHttp.createServer();
          // Bound slow-header attacks without cutting off long-lived SSE or
          // WebSocket streams.
          httpServer.headersTimeout = 30_000;
          return answerRequestsWhileStarting(httpServer);
        },
        {
          host: config.host ?? "127.0.0.1",
          port: config.port,
          gracefulShutdownTimeout: HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS,
          onSocketEnd: (record) => {
            connectionLog?.writeAsync(`${JSON.stringify(record)}\n`).catch(() => undefined);
          },
        },
      );
    }
  }),
);

const HttpResponseCompressionLive =
  typeof Bun !== "undefined" ? HttpResponseCompression.layerBun : HttpResponseCompression.layerNode;

const PlatformServicesLive = Layer.unwrap(
  Effect.gen(function* () {
    if (typeof Bun !== "undefined") {
      const { layer } = yield* Effect.promise(() => import("@effect/platform-bun/BunServices"));
      return layer;
    } else {
      const { layer } = yield* Effect.promise(() => import("@effect/platform-node/NodeServices"));
      return layer;
    }
  }),
);

// A compaction scheduled from Settings runs first: it needs the database file
// to itself, before the SQLite client below opens it. The HTTP listener is
// already up by then and labels its "starting" page while it runs.
const PersistenceLayerLive = Layer.empty.pipe(
  Layer.provideMerge(SqlitePersistenceLayerLive),
  Layer.provideMerge(DatabaseCompaction.startupLayer),
);

const VibePersistenceLive = VibeStoreLive.pipe(Layer.provide(PersistenceLayerLive));

// The command reactor records and checks the processes; the provider service
// adds what it found to a chat's next prompt. Both need the same instance.
const BackgroundTaskProcessesLive = BackgroundTaskProcesses.layer.pipe(
  Layer.provide(PersistenceLayerLive),
);

const ProviderCommandReactorWithActionApprovalLive = Layer.mergeAll(
  ActionApprovalBroker.layer,
  ProviderCommandReactorLive.pipe(
    Layer.provide(ActionApprovalBroker.layer),
    Layer.provide(VibePersistenceLive),
    Layer.provide(BackgroundTaskProcessesLive),
  ),
);

const ThreadArtifactLayerLive = ThreadArtifactService.layer.pipe(
  Layer.provideMerge(PersistenceLayerLive),
);

const ReactorLayerLive = Layer.empty.pipe(
  Layer.provideMerge(OrchestrationReactorLive),
  Layer.provideMerge(ProviderRuntimeIngestionLive),
  Layer.provideMerge(ProviderCommandReactorWithActionApprovalLive),
  Layer.provideMerge(CheckpointReactorLive),
  Layer.provideMerge(ThreadDeletionReactorLive.pipe(Layer.provide(ThreadArtifactLayerLive))),
  Layer.provideMerge(MessageEraseReactorLive),
  Layer.provideMerge(ProjectCheckReactorLive),
  Layer.provideMerge(ResponseApprovalReactorLive),
  Layer.provideMerge(PausedThreadResumerLive),
  Layer.provideMerge(IdleCompactionServiceLive),
  Layer.provideMerge(RuntimeReceiptBusLive),
  // Provided last so both the runtime ingestion (which feeds it usage reports
  // and token counts) and the command reactor (which gates work on it) resolve
  // the same guard instance.
);

const ProviderSessionDirectoryLayerLive = ProviderSessionDirectoryLive.pipe(
  Layer.provide(ProviderSessionRuntime.layer),
);

// `ProviderAdapterRegistryLive` is now a facade that resolves kind → adapter
// by looking up the default `ProviderInstance` per driver in the instance
// registry. Adapter construction itself moved inside each driver's
// `create()`; `ProviderEventLoggers.layer` owns the shared native/canonical
// NDJSON writers and is provided at the outer runtime layer so both
// `ProviderService` and the per-instance drivers read the same logger pair.
const ProviderLayerLive = ProviderServiceLive.pipe(
  Layer.provide(ServerSettingsLayerLive),
  Layer.provide(GlobalStandingRulesLive),
  Layer.provide(VibePersistenceLive),
  Layer.provide(BackgroundTaskProcessesLive),
  Layer.provide(ProviderAdapterRegistryLive),
  Layer.provideMerge(ProviderSessionDirectoryLayerLive),
);

const ThreadWorkPersistenceLayerLive = ThreadWorkObligationRepositoryLive.pipe(
  Layer.provideMerge(PersistenceLayerLive),
  Layer.provideMerge(ThreadArtifactLayerLive),
);

const BackgroundThreadWorkLayerLive = ThreadWorkSchedulerLive.pipe(
  Layer.provideMerge(ThreadWorkPersistenceLayerLive),
  Layer.provideMerge(RuntimeLeaseRegistryLive),
  Layer.provideMerge(ThreadSubscriptionRegistryLive),
);

const VcsDriverRegistryLayerLive = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProjectConfig.layer),
);

const SourceControlProviderRegistryLayerLive = SourceControlProviderRegistry.layer.pipe(
  Layer.provide(
    Layer.mergeAll(AzureDevOpsCli.layer, BitbucketApi.layer, GitHubCli.layer, GitLabCli.layer),
  ),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(VcsDriverRegistryLayerLive),
);

const GitManagerLayerLive = GitManager.layer.pipe(
  Layer.provideMerge(ProjectSetupScriptRunner.layer),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(SourceControlProviderRegistryLayerLive),
  Layer.provideMerge(TextGeneration.layer),
);

const GitLayerLive = Layer.empty.pipe(
  Layer.provideMerge(GitManagerLayerLive),
  Layer.provideMerge(GitVcsDriver.layer),
);

const GitWorkflowLayerLive = GitWorkflowService.layer.pipe(
  Layer.provideMerge(VcsDriverRegistryLayerLive),
  Layer.provideMerge(GitLayerLive),
);

const SourceControlRepositoryServiceLayerLive = SourceControlRepositoryService.layer.pipe(
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(SourceControlProviderRegistryLayerLive),
);

const ReviewLayerLive = ReviewService.layer.pipe(
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(VcsDriverRegistryLayerLive),
);

const VcsLayerLive = Layer.empty.pipe(
  Layer.provideMerge(VcsProjectConfig.layer),
  Layer.provideMerge(VcsDriverRegistryLayerLive),
  Layer.provideMerge(VcsProvisioningService.layer.pipe(Layer.provide(VcsDriverRegistryLayerLive))),
  Layer.provideMerge(GitWorkflowLayerLive),
  Layer.provideMerge(ReviewLayerLive),
  Layer.provideMerge(SourceControlRepositoryServiceLayerLive),
  Layer.provideMerge(VcsStatusBroadcaster.layer.pipe(Layer.provide(GitWorkflowLayerLive))),
);

const CheckpointingLayerLive = Layer.empty.pipe(
  Layer.provideMerge(CheckpointDiffQuery.layer),
  Layer.provideMerge(CheckpointStore.layer.pipe(Layer.provide(VcsDriverRegistryLayerLive))),
);

const PortScannerLayerLive = PortScanner.layer.pipe(Layer.provide(ProcessRunner.layer));

const TerminalLayerLive = TerminalManager.layer.pipe(
  Layer.provide(PtyAdapterLive),
  Layer.provide(PortScannerLayerLive),
);

const PreviewLayerLive = PreviewExpiry.layer.pipe(
  Layer.provide(PersistenceLayerLive),
  Layer.provideMerge(
    PreviewManager.layer.pipe(
      // Tab durability: sessions are rehydrated from SQLite at boot so open
      // tabs survive restarts.
      Layer.provide(PreviewSessionStoreLive.pipe(Layer.provide(PersistenceLayerLive))),
    ),
  ),
  Layer.provideMerge(PortScannerLayerLive),
);

// Agent Stack: the registry manager and the agent stores. Agents work in
// their chat thread's collaborative preview browser (per-thread profile), so
// there is no VM backend to wire. Store depends on the shared SQLite
// persistence layer.
const VmAgentPersistenceLayerLive = Layer.mergeAll(
  VmAgentStoreLive,
  VmAgentWorkspaceStoreLive,
  VmAgentCollaborationStoreLive,
  VmAgentScheduledSideChatStoreLive,
).pipe(Layer.provideMerge(PersistenceLayerLive));

const VmManagerLayerLive = VmManager.VmManagerLive;

const VmAgentWorkspaceLayerLive = VmAgentWorkspace.VmAgentWorkspaceLive;

const VmAgentCollaborationLayerLive = VmAgentCollaborationLive.pipe(
  Layer.provide(OrchestrationLayerLive),
);

const ScheduledSideChatRetentionLayerLive = ScheduledSideChatRetentionLive.pipe(
  Layer.provide(OrchestrationLayerLive),
);

const VmLayerLive = Layer.mergeAll(
  VmManagerLayerLive,
  VmAgentWorkspaceLayerLive,
  VmAgentCollaborationLayerLive,
  ScheduledSideChatRetentionLayerLive,
).pipe(
  // provideMerge keeps the agent stores in the runtime context for provider
  // identity injection and VM MCP toolkits while satisfying all VM services
  // through one sequential persistence boundary.
  Layer.provideMerge(VmAgentPersistenceLayerLive),
);

const VmAgentTaskSchedulerDependenciesLive = OrchestrationLayerLive.pipe(
  Layer.provideMerge(VmLayerLive),
);

const VmAgentTaskSchedulerLayerLive = VmAgentTaskSchedulerLive.pipe(
  Layer.provide(VmAgentTaskSchedulerDependenciesLive),
);

const VibeVerificationWithReclaimLive = Layer.effect(
  VibeVerification,
  Effect.gen(function* () {
    const boards = yield* VibeBoards;
    return yield* makeVibeVerification({
      git: boards.git,
      reserveMemory: boards.reserveHandInMemory,
      onLowDisk: () =>
        Effect.runPromise(
          boards.reclaimStorageUnderPressure({ force: true }).pipe(Effect.asVoid, Effect.ignore),
        ),
    });
  }),
);

// Vibe boards: the store, the board service and the loop that runs items.
// Self-contained like the agent task scheduler, so the runtime chain's type
// stays small enough for the compiler to resolve.
const VibeBoardsWithPersistenceLive = VibeBoardsLive.pipe(Layer.provideMerge(VibePersistenceLive));
const VibeLayerLive = VibeSchedulerLive.pipe(
  Layer.provideMerge(VibeVerificationWithReclaimLive),
  Layer.provide(HostMemoryProbeLive.pipe(Layer.provide(DesktopTelemetryReceiverLayerLive))),
  Layer.provideMerge(VibeBoardsWithPersistenceLive),
  Layer.provide(
    Layer.mergeAll(
      OrchestrationLayerLive,
      GitVcsDriver.layer,
      ProviderLayerLive,
      ServerSettingsLayerLive,
      VibeConnectedComputersLive,
    ),
  ),
);

const WorkspaceEntriesLayerLive = WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer));

const WorkspaceFileSystemLayerLive = WorkspaceFileSystem.layer.pipe(
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(WorkspaceEntriesLayerLive),
);

const CodeIdeLayerLive = Layer.mergeAll(
  CodeGitService.layer.pipe(Layer.provide(VcsProcess.layer), Layer.provide(WorkspacePaths.layer)),
  CodeLspService.layer.pipe(Layer.provide(WorkspacePaths.layer)),
  CodeDebugService.layer.pipe(Layer.provide(WorkspacePaths.layer)),
);

const WorkspaceLayerLive = Layer.mergeAll(
  WorkspacePaths.layer,
  WorkspaceEntriesLayerLive,
  WorkspaceFileSystemLayerLive,
  CodeIdeLayerLive,
);

const ProjectFaviconResolverLayerLive = ProjectFaviconResolver.layer.pipe(
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(T3ProjectFileLoader.layer),
);

const AuthLayerLive = EnvironmentAuth.layer.pipe(
  Layer.provideMerge(PersistenceLayerLive),
  Layer.provide(ServerSecretStore.layer),
);

const ProviderRuntimeLayerLive = ProviderSessionReaperLive.pipe(
  Layer.provideMerge(BackgroundThreadWorkLayerLive),
  Layer.provideMerge(ProviderLayerLive),
  Layer.provideMerge(OrchestrationLayerLive),
);

const RuntimeCoreDependenciesLive = ReactorLayerLive.pipe(
  // Core Services
  Layer.provideMerge(Layer.merge(ServerSettingsLayerLive, HostApprovalAskpass.layer)),
  Layer.provideMerge(CheckpointingLayerLive),
  Layer.provideMerge(SourceControlProviderRegistryLayerLive),
  Layer.provideMerge(GitLayerLive),
  Layer.provideMerge(VcsLayerLive),
  Layer.provideMerge(ProviderRuntimeLayerLive),
  Layer.provideMerge(Layer.mergeAll(TerminalLayerLive, PreviewLayerLive, VmLayerLive)),
  Layer.provideMerge(Layer.merge(VmAgentTaskSchedulerLayerLive, VibeLayerLive)),
  Layer.provideMerge(PersistenceLayerLive),
  Layer.provideMerge(Keybindings.layer),
  Layer.provideMerge(
    Layer.merge(
      ProviderNewModelWatcherLive.pipe(Layer.provideMerge(ProviderRegistryLive)),
      CodexResetFeedWatcherLive,
    ),
  ),
  // The instance registry is the new routing keystone — text generation,
  // adapter lookup, and runtime ingestion all resolve `ProviderInstanceId`
  // through this layer. Built-in drivers come from `BUILT_IN_DRIVERS`;
  // `providerInstances` hydration merges `settings.providers.<kind>`
  // with explicit `providerInstances` entries on boot.
  Layer.provideMerge(
    Layer.merge(
      ProviderInstanceRegistryHydrationLive.pipe(Layer.provide(PersistenceLayerLive)),
      PtyAdapterLive,
    ),
  ),
  // Shared native/canonical NDJSON writers used by both the per-instance
  // drivers (native stream, written from inside each `<X>Adapter`) and
  // `ProviderService` (canonical stream, written after event normalization).
  // Provided once at the runtime level so every consumer sees the same
  // logger instances.
  Layer.provideMerge(
    Layer.mergeAll(
      ProviderEventLoggers.layer,
      ProjectCheckStoreLive,
      SollaSkillsStoreLive,
      GlobalStandingRulesLive,
    ),
  ),
  // `OpenCodeDriver.create()` yields `OpenCodeRuntime`; previously the old
  // `ProviderRegistryLive` pulled `OpenCodeRuntimeLive` in for itself, but
  // the rewritten registry reads snapshots off the instance registry and
  // no longer transitively provides it. Exposing it at the runtime level
  // keeps a single Live for all opencode consumers.
  Layer.provideMerge(OpenCodeRuntime.OpenCodeRuntimeLive),
  Layer.provideMerge(WorkspaceLayerLive),
  Layer.provideMerge(ProjectFaviconResolverLayerLive),
  Layer.provideMerge(RepositoryIdentityResolver.layer),
  Layer.provideMerge(ServerEnvironment.layer),
  Layer.provideMerge(AuthLayerLive),
  Layer.provideMerge(Layer.merge(ServerSecretStore.layer, AgentContacts.layer)),
);

const WebPushLayerLive = WebPushLive.pipe(
  Layer.provide(WebPushTransport.layer),
  Layer.provide(PersistenceLayerLive),
  Layer.provide(ServerSecretStore.layer),
);
const WebPushRuntimeLive = WebPushReactorLive.pipe(
  Layer.provideMerge(RuntimeCoreDependenciesLive),
  Layer.provideMerge(WebPushLayerLive),
);

// Agent calls: the in-memory call registry (shared by RPCs, HTTP voice routes
// and the agent_workspace tool) and the reactor that rings on blockers and
// questions and pushes call state to devices.
const AgentCallsLayerLive = AgentCalls.layer.pipe(
  Layer.provide(ServerSettingsLayerLive),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(VmAgentPersistenceLayerLive),
);
// Agent Messages: hears texts on a Mac the moment they land and hands each to
// the agent the user authorized its sender for (see messages/AgentMessages.ts).
const AgentMessagesLayerLive = AgentMessages.layer.pipe(
  Layer.provide(VmAgentPersistenceLayerLive),
  Layer.provide(remoteMessagesHistoryLayer),
);
const AgentCallRuntimeLive = Layer.mergeAll(
  AgentCallReactorLive,
  AppUpdateResumeLive,
  // A stopped chat lets go of its browser tabs (needs projections and tabs),
  // except a tab whose agent waits to be told the person handed it back.
  PreviewControlRelease.layer.pipe(Layer.provide(PreviewControlNotices.layer)),
  PreviewCredentialRequests.layer,
  // A download held for an answer rings the chat's agent and pushes to devices.
  PreviewDownloadAttention.layer,
  // A simulator an agent starts opens in that chat's Simulator panel.
  SimulatorAutoView.layer,
  // AGY sign-in terminals a previous run left behind overwrite the account.
  AntigravityOrphans.layer,
  // A chat started with project_chat reports back to the chat that started it.
  SpawnedChatNotices.layer,
).pipe(
  // Agent mode's question countdowns; the WebSocket reads them.
  Layer.provideMerge(AgentModeAutoAnswersLive),
  Layer.provideMerge(FollowUpSuggestionsLive),
  Layer.provideMerge(AgentCallsLayerLive),
  Layer.provideMerge(AgentMessagesLayerLive),
  Layer.provideMerge(WebPushRuntimeLive),
);

const RuntimeDependenciesLive = AgentCallRuntimeLive.pipe(
  // Misc.
  Layer.provideMerge(BackgroundLayerLive),
  Layer.provideMerge(ResourceDiagnosticsLayerLive),
  Layer.provideMerge(HostVitalsMonitor.layer),
  Layer.provideMerge(AppUpdateService.layer.pipe(Layer.provide(DesktopAppUpdater.layer))),
  Layer.provideMerge(DeviceManager.layer),
  Layer.provideMerge(RelayedEnvironments.layer.pipe(Layer.provide(ServerSettingsLayerLive))),
  Layer.provideMerge(ImageThumbnails.layer),
  Layer.provideMerge(ProjectFolderUsage.layer.pipe(Layer.provide(PersistenceLayerLive))),
  Layer.provideMerge(ProjectFolderRemoval.layer.pipe(Layer.provide(ProcessRunner.layer))),
  Layer.provideMerge(DatabaseCompaction.layer.pipe(Layer.provide(PersistenceLayerLive))),
  Layer.provideMerge(ChatHistoryCleanup.layer.pipe(Layer.provide(PersistenceLayerLive))),
  Layer.provideMerge(TraceDiagnostics.layer),
  Layer.provideMerge(AnalyticsService.layer),
  Layer.provideMerge(ExternalLauncher.layer),
  Layer.provideMerge(ServerLifecycleEvents.layer),
  Layer.provide(NetService.layer),
);

const RuntimeServicesLive = ServerRuntimeStartup.layer.pipe(
  Layer.provideMerge(RuntimeDependenciesLive),
);

export const makeRoutesLayer = Layer.mergeAll(
  Layer.mergeAll(
    HttpApiBuilder.layer(EnvironmentHttpApi).pipe(
      Layer.provide(authHttpApiLayer),
      Layer.provide(orchestrationHttpApiLayer),
      Layer.provide(serverEnvironmentHttpApiLayer),
      Layer.provide(environmentAuthenticatedAuthLayer),
    ),
    otlpTracesProxyRouteLayer,
    webPageLifecycleRouteLayer,
    orchestratorRealtimeTokenRouteLayer,
    orchestratorLiveRouteLayer,
    orchestratorLookupRouteLayer,
    orchestratorRunCommandRouteLayer,
    agentCallRouteLayer,
    assetRouteLayer,
    fileViewRouteLayer,
    imageConversionRouteLayer,
    linkPreviewRouteLayer,
    staticAndDevRouteLayer,
    websocketRpcRouteLayer,
    mediaChannelRouteLayer,
    relayRouteLayer,
    remoteConsultRouteLayer,
    remoteMessagesRouteLayer.pipe(
      HttpRouter.provideRequest(VmAgentPersistenceLayerLive),
      HttpRouter.provideRequest(remoteMessagesHistoryLayer),
    ),
    usageResetNoticeRouteLayer,
    connectedDeployRouteLayer,
    HostApprovalAskpass.hostApprovalAskpassRouteLayer,
  ),
  McpHttpServer.layer.pipe(
    Layer.provide(McpSessionRegistry.layer),
    Layer.provide(PersistenceLayerLive),
  ),
).pipe(
  HttpRouter.provideRequest(ThreadArtifactLayerLive),
  HttpRouter.provideRequest(OrchestratorLiveLayer),
  HttpRouter.provideRequest(
    VoiceLookupsLayer.pipe(
      Layer.provideMerge(ThreadHistoryQuery.layer),
      Layer.provide(PersistenceLayerLive),
    ),
  ),
  HttpRouter.provideRequest(AgentCallLiveLayer),
  Layer.provide(ActionApprovalBroker.layer),
  Layer.provide(PreviewMediaBroker.layer),
  Layer.provide(PreviewAutomationBroker.layer),
  Layer.provide(DesktopAppUpdater.layer),
  Layer.provide(RemoteControlBroker.layer),
  Layer.provide(MediaRelay.layer),
  Layer.provide(TabAudioRelay.layer),
  Layer.provide(RemoteFrameRelay.layer),
  Layer.provide(HostApprovalBroker.layer),
  Layer.provide(ServerSelfUpdate.layer),
  Layer.provide(browserApiCorsLayer),
  Layer.provide(httpRequestBodyLimitLayer),
  Layer.provide(httpCompressionLayer),
);

export const makeServerLayer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;

    yield* fixPath();

    const httpListeningLayer = Layer.effectDiscard(
      Effect.gen(function* () {
        yield* HttpServer.HttpServer;
        const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
        yield* startup.markHttpListening;
      }),
    );
    const runtimeStateLayer = Layer.effectDiscard(
      Effect.acquireRelease(
        Effect.gen(function* () {
          const server = yield* HttpServer.HttpServer;
          const address = server.address;
          if (typeof address === "string" || !("port" in address)) {
            return;
          }

          const state = yield* makePersistedServerRuntimeState({
            config,
            port: address.port,
          });
          yield* persistServerRuntimeState({
            path: config.serverRuntimeStatePath,
            state,
          });
        }),
        () => clearPersistedServerRuntimeState(config.serverRuntimeStatePath),
      ),
    );
    const tailscaleServeLayer = config.tailscaleServeEnabled
      ? Layer.effectDiscard(
          Effect.acquireRelease(
            Effect.gen(function* () {
              const server = yield* HttpServer.HttpServer;
              const address = server.address;
              if (typeof address === "string" || !("port" in address)) {
                return null;
              }

              const localPort = address.port;
              return yield* ensureTailscaleServe({
                localPort,
                servePort: config.tailscaleServePort,
                localHost: "127.0.0.1",
              }).pipe(
                Effect.as({ localPort, servePort: config.tailscaleServePort }),
                Effect.tap(() =>
                  Effect.logInfo("Tailscale Serve configured", {
                    localPort,
                    servePort: config.tailscaleServePort,
                  }),
                ),
                Effect.catch((cause) =>
                  Effect.logWarning("Failed to configure Tailscale Serve", {
                    cause,
                    localPort,
                    servePort: config.tailscaleServePort,
                  }).pipe(Effect.as(null)),
                ),
              );
            }),
            (configured) =>
              configured
                ? disableTailscaleServe({ servePort: configured.servePort }).pipe(
                    Effect.tap(() =>
                      Effect.logInfo("Tailscale Serve disabled", {
                        servePort: configured.servePort,
                      }),
                    ),
                    Effect.catch((cause) =>
                      Effect.logWarning("Failed to disable Tailscale Serve", {
                        cause,
                        servePort: configured.servePort,
                      }),
                    ),
                  )
                : Effect.void,
          ),
        )
      : Layer.empty;
    const serverApplicationLayer = Layer.mergeAll(
      HttpRouter.serve(makeRoutesLayer, {
        disableLogger: !config.logWebSocketEvents,
      }),
      httpListeningLayer,
      runtimeStateLayer,
      tailscaleServeLayer,
      voiceNoteRuntimeStartupLayer({
        baseDir: config.baseDir,
        desktop: config.desktopBootstrapToken !== undefined,
        development: config.devUrl !== undefined,
      }),
      ActivityPayloadCompactionLive,
      ActivityFullOutputCompressionLive,
      EventStoreRetentionCompactionLive,
    );

    return serverApplicationLayer.pipe(
      Layer.provideMerge(RuntimeServicesLive),
      Layer.provideMerge(HttpResponseCompressionLive),
      Layer.provideMerge(HttpServerLive),
      Layer.provide(ApplicationObservabilityLive),
      Layer.provideMerge(FetchHttpClient.layer),
      Layer.provideMerge(VcsProcess.layer),
      Layer.provideMerge(PlatformServicesLive),
    );
  }),
);

// Important: Only `ServerConfig` should be provided by the CLI layer!!! Don't let other requirements leak into the launch layer.
export const runServer = Layer.launch(makeServerLayer);
