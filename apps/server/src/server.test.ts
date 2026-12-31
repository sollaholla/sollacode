import { retainedAssetsDir } from "./http/retainedAssets.ts";
import { WebPush } from "./notifications/WebPush.ts";
import { AgentModeAutoAnswers } from "./agentMode/AgentModeAnswerReactor.ts";
import { FollowUpSuggestions } from "./composer/FollowUpSuggestions.ts";
import { GlobalStandingRules } from "./provider/globalStandingRules.ts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";
import * as NodeOS from "node:os";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { createVibeBoardReceiver } from "@t3tools/shared/vibeBoardPatches";

import {
  AuthAdministrativeScopes,
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthTokenExchangeGrantType,
  CommandId,
  type DatabaseStorageStatus,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  GitCommandError,
  KeybindingRule,
  MessageId,
  type OrchestrationMessage,
  ExternalLauncherCommandNotFoundError,
  type OrchestrationThreadShell,
  type OrchestrationThreadStreamItem,
  TerminalNotRunningError,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationProject,
  type OrchestrationProjectFolders,
  ORCHESTRATION_WS_METHODS,
  type PreviewEvent,
  type ServerProvider,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ResolvedKeybindingRule,
  ThreadId,
  WEB_PAGE_LIFECYCLE_MAX_BODY_BYTES,
  WEB_PAGE_LIFECYCLE_PATH,
  type ServerSettingsPatch,
  type WebPageLifecycleReport,
  VibeReleaseId,
  WS_METHODS,
  WsRpcGroup,
  EditorId,
} from "@t3tools/contracts";
import {
  computeDpopAccessTokenHash,
  computeDpopJwkThumbprint,
  type DpopPublicJwk,
} from "@t3tools/shared/dpop";
import { assert, it } from "@effect/vitest";
import { assertFailure, assertInclude, assertTrue } from "@effect/vitest/utils";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/unstable/process";
import {
  FetchHttpClient,
  HttpBody,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpRouter,
  HttpServer,
} from "effect/unstable/http";
import { OtlpSerialization, OtlpTracer } from "effect/unstable/observability";
import { RpcClient, RpcSerialization } from "effect/unstable/rpc";
import * as Socket from "effect/unstable/socket/Socket";
import { vi } from "vite-plus/test";

const TEST_EPOCH = DateTime.makeUnsafe("1970-01-01T00:00:00.000Z");
const encodeUnknownJson = Schema.encodeEffect(Schema.UnknownFromJsonString);

import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as ServerConfig from "./config.ts";
import { hostRepairWorkspaceName } from "./hostRepair.ts";
import * as HttpResponseCompression from "./httpCompression/HttpResponseCompression.ts";
import { makeRoutesLayer } from "./server.ts";
import { HostApprovalAskpass } from "./hostApproval/sudoAskpass.ts";
import {
  coalesceThreadStreamItems,
  resolveAvailableEditorsForConfig,
  THREAD_RESUME_MAX_EVENTS,
} from "./ws.ts";
import * as CheckpointDiffQuery from "./checkpointing/CheckpointDiffQuery.ts";
import * as GitManager from "./git/GitManager.ts";
import * as Keybindings from "./keybindings.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as OrchestrationEngine from "./orchestration/Services/OrchestrationEngine.ts";
import { OrchestrationListenerCallbackError } from "./orchestration/Errors.ts";
import * as ProjectionSnapshotQuery from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import { ThreadSubscriptionRegistryLive } from "./orchestration/Layers/ThreadSubscriptionRegistry.ts";
import { PausedThreadResumer } from "./orchestration/PausedThreadResumer.ts";
import * as ThreadPendingWorkSignal from "./persistence/Services/ThreadPendingWorkSignal.ts";
import { SqlitePersistenceMemory } from "./persistence/Layers/Sqlite.ts";
import { OrchestrationCommandReceiptRepository } from "./persistence/Services/OrchestrationCommandReceipts.ts";
import { PersistenceSqlError } from "./persistence/Errors.ts";
import * as ProviderRegistry from "./provider/Services/ProviderRegistry.ts";
import { ProviderInstanceRegistry } from "./provider/Services/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "./provider/ProviderDriver.ts";
import { makeManualOnlyProviderMaintenanceCapabilities } from "./provider/providerMaintenance.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as VmManager from "./vm/VmManager.ts";
import * as VmAgentTaskScheduler from "./vm/VmAgentTaskScheduler.ts";
import * as VmAgentWorkspace from "./vm/VmAgentWorkspace.ts";
import * as VmAgentCollaboration from "./vm/VmAgentCollaboration.ts";
import { VmAgentStore } from "./persistence/Services/VmAgents.ts";
import { VmAgentCollaborationStore } from "./persistence/Services/VmAgentCollaborations.ts";
import * as TextGeneration from "./textGeneration/TextGeneration.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as PortScanner from "./preview/PortScanner.ts";
import * as BrowserTraceCollector from "./observability/BrowserTraceCollector.ts";
import { recordServerTrace } from "./observability/serverTrace.test-fixture.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as T3ProjectFileLoader from "./project/T3ProjectFileLoader.ts";
import * as ProjectSetupScriptRunner from "./project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import * as CodeGitService from "./code/CodeGitService.ts";
import * as CodeLspService from "./code/CodeLspService.ts";
import * as CodeDebugService from "./code/CodeDebugService.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsDriver from "./vcs/VcsDriver.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as VcsDriverRegistry from "./vcs/VcsDriverRegistry.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as ReviewService from "./review/ReviewService.ts";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import * as DesktopTelemetryReceiver from "./resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as NativeTelemetryClient from "./resourceTelemetry/NativeTelemetryClient.ts";
import * as ResourceAttribution from "./resourceTelemetry/ResourceAttribution.ts";
import * as HostVitalsMonitor from "./hostVitals/HostVitalsMonitor.ts";
import * as AppUpdateService from "./appUpdate/AppUpdateService.ts";
import * as DeviceManager from "./devices/DeviceManager.ts";
import * as RelayedEnvironments from "./relay/RelayedEnvironments.ts";
import * as AgentCalls from "./vm/AgentCalls.ts";
import { AgentMessages } from "./messages/AgentMessages.ts";
import {
  VibeBoards,
  VibeBoardsLive,
  makeInitialReleaseRecord,
  type VibeBoardsShape,
} from "./vibe/VibeBoards.ts";
import { VibeScheduler, VibeSchedulerLive } from "./vibe/VibeScheduler.ts";
import { createAttachmentId } from "./attachmentStore.ts";
import { ProjectionThreadMessageRepositoryLive } from "./persistence/Layers/ProjectionThreadMessages.ts";
import { ProjectionThreadMessageRepository } from "./persistence/Services/ProjectionThreadMessages.ts";
import { VibeStoreLive } from "./persistence/Layers/VibeStore.ts";
import { ThreadWorkObligationRepository } from "./persistence/Services/ThreadWorkObligations.ts";
import * as ImageThumbnails from "./assets/ImageThumbnails.ts";
import * as ProjectFolderRemoval from "./project/ProjectFolderRemoval.ts";
import * as ProjectFolderUsage from "./project/ProjectFolderUsage.ts";
import * as DatabaseCompaction from "./persistence/DatabaseCompaction.ts";
import * as ChatHistoryCleanup from "./persistence/ChatHistoryCleanup.ts";
import * as ResourceTelemetry from "./resourceTelemetry/ResourceTelemetry.ts";
import * as Data from "effect/Data";

const defaultProjectId = ProjectId.make("project-default");
const defaultThreadId = ThreadId.make("thread-default");
const defaultDesktopBootstrapToken = "test-desktop-bootstrap-token";
const defaultModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5-codex",
} as const;
const testEnvironmentDescriptor = {
  environmentId: EnvironmentId.make("environment-test"),
  label: "Test environment",
  platform: {
    os: "darwin" as const,
    arch: "arm64" as const,
  },
  serverVersion: "0.0.0-test",
  capabilities: {
    repositoryIdentity: true,
  },
};
const makeDefaultOrchestrationReadModel = () => {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    snapshotSequence: 0,
    updatedAt: now,
    projects: [
      {
        id: defaultProjectId,
        title: "Default Project",
        workspaceRoot: "/tmp/default-project",
        defaultModelSelection,
        scripts: [],
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      },
    ],
    threads: [
      {
        id: defaultThreadId,
        projectId: defaultProjectId,
        title: "Default Thread",
        modelSelection: defaultModelSelection,
        interactionMode: "default" as const,
        runtimeMode: "full-access" as const,
        branch: null,
        worktreePath: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        latestTurn: null,
        messages: [],
        session: null,
        activities: [],
        proposedPlans: [],
        checkpoints: [],
        deletedAt: null,
      },
    ],
  };
};

const registeredWorkspaceProjectionLayer = (...workspaceRoots: ReadonlyArray<string>) => ({
  getShellSnapshot: () =>
    Effect.succeed({
      snapshotSequence: 1,
      projects: workspaceRoots.map((workspaceRoot, index) => ({
        ...makeDefaultOrchestrationReadModel().projects[0]!,
        id: ProjectId.make(`project-registered-${index}`),
        workspaceRoot,
      })),
      threads: [],
      updatedAt: "2026-01-01T00:00:00.000Z",
    }),
});

const defaultProjectProjectionLayer = (workspaceRoot: string) => {
  const project = {
    ...makeDefaultOrchestrationReadModel().projects[0]!,
    workspaceRoot,
  };
  return {
    getShellSnapshot: () =>
      Effect.succeed({
        snapshotSequence: 1,
        projects: [project],
        threads: [],
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    getProjectShellById: (projectId: ProjectId) =>
      Effect.succeed(projectId === defaultProjectId ? Option.some(project) : Option.none()),
  };
};

const makeDefaultOrchestrationThreadShell = (
  overrides: Partial<OrchestrationThreadShell> = {},
): OrchestrationThreadShell => {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    id: defaultThreadId,
    projectId: defaultProjectId,
    title: "Default Thread",
    modelSelection: defaultModelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestTurn: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    session: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    ...overrides,
  };
};

const browserOtlpTracingLayer = Layer.mergeAll(
  FetchHttpClient.layer,
  OtlpSerialization.layerJson,
  Layer.succeed(HttpClient.TracerDisabledWhen, () => true),
);

const makeAuthTestLayer = () =>
  EnvironmentAuth.layer.pipe(
    Layer.provide(SqlitePersistenceMemory),
    Layer.provide(ServerSecretStore.layer),
  );

const makeBrowserOtlpPayload = (spanName: string) =>
  Effect.gen(function* () {
    const collector = yield* Effect.acquireRelease(
      Effect.promise(async () => {
        const NodeHttp = await import("node:http");

        return await new Promise<{
          readonly close: () => Promise<void>;
          readonly firstRequest: Promise<{
            readonly body: string;
            readonly contentType: string | null;
          }>;
          readonly url: string;
        }>((resolve, reject) => {
          let resolveFirstRequest:
            | ((request: { readonly body: string; readonly contentType: string | null }) => void)
            | undefined;
          const firstRequest = new Promise<{
            readonly body: string;
            readonly contentType: string | null;
          }>((resolveRequest) => {
            resolveFirstRequest = resolveRequest;
          });

          const server = NodeHttp.createServer((request, response) => {
            const chunks: Buffer[] = [];
            request.on("data", (chunk) => {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            });
            request.on("end", () => {
              resolveFirstRequest?.({
                body: Buffer.concat(chunks).toString("utf8"),
                contentType: request.headers["content-type"] ?? null,
              });
              resolveFirstRequest = undefined;
              response.statusCode = 204;
              response.end();
            });
          });

          server.on("error", reject);
          server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (!address || typeof address === "string") {
              reject(new Error("Expected TCP collector address"));
              return;
            }

            resolve({
              url: `http://127.0.0.1:${address.port}/v1/traces`,
              firstRequest,
              close: () =>
                new Promise<void>((resolveClose, rejectClose) => {
                  server.close((error) => {
                    if (error) {
                      rejectClose(error);
                      return;
                    }
                    resolveClose();
                  });
                }),
            });
          });
        });
      }),
      ({ close }) => Effect.promise(close),
    );

    const runtime = ManagedRuntime.make(
      OtlpTracer.layer({
        url: collector.url,
        exportInterval: "10 millis",
        resource: {
          serviceName: "t3-web",
          attributes: {
            "service.runtime": "t3-web",
            "service.mode": "browser",
            "service.version": "test",
          },
        },
      }).pipe(Layer.provide(browserOtlpTracingLayer)),
    );

    try {
      yield* Effect.promise(() => runtime.runPromise(Effect.void.pipe(Effect.withSpan(spanName))));
    } finally {
      yield* Effect.promise(() => runtime.dispose());
    }

    const request = yield* Effect.promise(() => collector.firstRequest).pipe(
      Effect.orDie,
      Effect.timeoutOrElse({
        duration: "1 second",
        orElse: () => Effect.die(new Error("Timed out waiting for OTLP trace export")),
      }),
    );
    // @effect-diagnostics-next-line preferSchemaOverJson:off
    return JSON.parse(request.body) as OtlpTracer.TraceData;
  });

const buildAppUnderTest = (options?: {
  config?: Partial<ServerConfig.ServerConfig["Service"]>;
  vibeBoards?: VibeBoardsShape;
  layers?: {
    keybindings?: Partial<Keybindings.Keybindings["Service"]>;
    providerRegistry?: Partial<ProviderRegistry.ProviderRegistry["Service"]>;
    providerInstanceRegistry?: Partial<ProviderInstanceRegistry["Service"]>;
    serverSettings?: Partial<ServerSettings.ServerSettingsService["Service"]>;
    externalLauncher?: Partial<ExternalLauncher.ExternalLauncher["Service"]>;
    vcsDriver?: Partial<VcsDriver.VcsDriver["Service"]>;
    vcsDriverRegistry?: Partial<VcsDriverRegistry.VcsDriverRegistry["Service"]>;
    gitVcsDriver?: Partial<GitVcsDriver.GitVcsDriver["Service"]>;
    gitManager?: Partial<GitManager.GitManager["Service"]>;
    sourceControlRepositoryService?: Partial<
      SourceControlRepositoryService.SourceControlRepositoryService["Service"]
    >;
    reviewService?: Partial<ReviewService.ReviewService["Service"]>;
    vcsStatusBroadcaster?: Partial<VcsStatusBroadcaster.VcsStatusBroadcaster["Service"]>;
    projectSetupScriptRunner?: Partial<
      ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]
    >;
    terminalManager?: Partial<TerminalManager.TerminalManager["Service"]>;
    vmManager?: Partial<VmManager.VmManager["Service"]>;
    orchestrationEngine?: Partial<OrchestrationEngine.OrchestrationEngineService["Service"]>;
    commandReceipts?: Partial<OrchestrationCommandReceiptRepository["Service"]>;
    threadPendingWorkSignal?: Partial<ThreadPendingWorkSignal.ThreadPendingWorkSignal["Service"]>;
    projectionSnapshotQuery?: Partial<ProjectionSnapshotQuery.ProjectionSnapshotQuery["Service"]>;
    checkpointDiffQuery?: Partial<CheckpointDiffQuery.CheckpointDiffQuery["Service"]>;
    browserTraceCollector?: Partial<BrowserTraceCollector.BrowserTraceCollector["Service"]>;
    serverLifecycleEvents?: Partial<ServerLifecycleEvents.ServerLifecycleEvents["Service"]>;
    serverRuntimeStartup?: Partial<ServerRuntimeStartup.ServerRuntimeStartup["Service"]>;
    serverEnvironment?: Partial<ServerEnvironment.ServerEnvironment["Service"]>;
    repositoryIdentityResolver?: Partial<
      RepositoryIdentityResolver.RepositoryIdentityResolver["Service"]
    >;
    workspacePaths?: WorkspacePaths.WorkspacePaths["Service"];
    nativeTelemetryClient?: Partial<NativeTelemetryClient.NativeTelemetryClient["Service"]>;
    desktopTelemetryReceiver?: Partial<
      DesktopTelemetryReceiver.DesktopTelemetryReceiver["Service"]
    >;
    imageThumbnails?: Partial<ImageThumbnails.ImageThumbnails["Service"]>;
    projectFolderUsage?: Partial<ProjectFolderUsage.ProjectFolderUsage["Service"]>;
    projectFolderRemoval?: Partial<ProjectFolderRemoval.ProjectFolderRemoval["Service"]>;
    databaseStorage?: Partial<DatabaseCompaction.DatabaseStorage["Service"]>;
    globalStandingRules?: GlobalStandingRules["Service"];
  };
}) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const tempBaseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-router-test-" });
    const baseDir = options?.config?.baseDir ?? tempBaseDir;
    const devUrl = options?.config?.devUrl;
    const derivedPaths = yield* ServerConfig.deriveServerPaths(baseDir, devUrl);
    const config: ServerConfig.ServerConfig["Service"] = {
      logLevel: "Info",
      traceMinLevel: "Info",
      traceTimingEnabled: true,
      traceBatchWindowMs: 200,
      traceMaxBytes: 10 * 1024 * 1024,
      traceMaxFiles: 10,
      otlpTracesUrl: undefined,
      otlpMetricsUrl: undefined,
      otlpExportIntervalMs: 10_000,
      otlpServiceName: "t3-server",
      mode: "desktop",
      port: 0,
      host: "127.0.0.1",
      cwd: process.cwd(),
      baseDir,
      ...derivedPaths,
      staticDir: undefined,
      devUrl,
      devAllowedOrigins: [],
      noBrowser: true,
      startupPresentation: "browser",
      desktopBootstrapToken: defaultDesktopBootstrapToken,
      autoBootstrapProjectFromCwd: false,
      logWebSocketEvents: false,
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
      ...options?.config,
    };
    const layerConfig = ServerConfig.layer(config);
    const defaultVcsDriver: VcsDriver.VcsDriver["Service"] = {
      capabilities: {
        kind: "git",
        supportsWorktrees: true,
        supportsBookmarks: false,
        supportsAtomicSnapshot: false,
        supportsPushDefaultRemote: true,
        ignoreClassifier: "native",
      },
      execute: () =>
        Effect.succeed({
          exitCode: ChildProcessSpawner.ExitCode(0),
          stdout: "",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        }),
      detectRepository: () => Effect.succeed(null),
      isInsideWorkTree: () => Effect.succeed(false),
      listWorkspaceFiles: () =>
        Effect.succeed({
          paths: [],
          truncated: false,
          freshness: {
            source: "live-local",
            observedAt: TEST_EPOCH,
            expiresAt: Option.none(),
          },
        }),
      listRemotes: () =>
        Effect.succeed({
          remotes: [],
          freshness: {
            source: "live-local",
            observedAt: TEST_EPOCH,
            expiresAt: Option.none(),
          },
        }),
      filterIgnoredPaths: (_cwd, relativePaths) => Effect.succeed(relativePaths),
      initRepository: () => Effect.void,
      ...options?.layers?.vcsDriver,
    };
    const vcsDriverRegistryLayer = Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
      get: () => Effect.succeed(defaultVcsDriver),
      detect: (input) =>
        defaultVcsDriver.detectRepository(input.cwd).pipe(
          Effect.flatMap((repository) =>
            repository
              ? Effect.succeed(repository)
              : defaultVcsDriver.isInsideWorkTree(input.cwd).pipe(
                  Effect.map((isInsideWorkTree) =>
                    isInsideWorkTree
                      ? {
                          kind: "git" as const,
                          rootPath: input.cwd,
                          metadataPath: null,
                          freshness: {
                            source: "live-local" as const,
                            observedAt: TEST_EPOCH,
                            expiresAt: Option.none(),
                          },
                        }
                      : null,
                  ),
                ),
          ),
          Effect.map((repository) =>
            repository
              ? ({
                  kind: repository.kind,
                  repository,
                  driver: defaultVcsDriver,
                } satisfies VcsDriverRegistry.VcsDriverHandle)
              : null,
          ),
        ),
      resolve: (input) =>
        Effect.succeed({
          kind:
            input.requestedKind === "auto" || !input.requestedKind ? "git" : input.requestedKind,
          repository: {
            kind:
              input.requestedKind === "auto" || !input.requestedKind ? "git" : input.requestedKind,
            rootPath: input.cwd,
            metadataPath: null,
            freshness: {
              source: "live-local",
              observedAt: TEST_EPOCH,
              expiresAt: Option.none(),
            },
          },
          driver: defaultVcsDriver,
        }),
      ...options?.layers?.vcsDriverRegistry,
    });
    const gitVcsDriverLayer = Layer.mock(GitVcsDriver.GitVcsDriver)({
      ...options?.layers?.gitVcsDriver,
    });
    const gitManagerLayer = Layer.mock(GitManager.GitManager)({
      ...options?.layers?.gitManager,
    });
    const workspacePathsLayer = options?.layers?.workspacePaths
      ? Layer.succeed(WorkspacePaths.WorkspacePaths, options.layers.workspacePaths)
      : WorkspacePaths.layer;
    const workspaceEntriesLayer = WorkspaceEntries.layer.pipe(
      Layer.provide(workspacePathsLayer),
      Layer.provideMerge(vcsDriverRegistryLayer),
    );
    const workspaceAndProjectServicesLayer = Layer.mergeAll(
      workspacePathsLayer,
      workspaceEntriesLayer,
      WorkspaceFileSystem.layer.pipe(
        Layer.provide(workspacePathsLayer),
        Layer.provide(workspaceEntriesLayer),
      ),
      CodeGitService.layer.pipe(
        Layer.provide(VcsProcess.layer),
        Layer.provide(workspacePathsLayer),
      ),
      CodeLspService.layer.pipe(Layer.provide(workspacePathsLayer)),
      CodeDebugService.layer.pipe(Layer.provide(workspacePathsLayer)),
      ProjectFaviconResolver.layer.pipe(
        Layer.provide(workspacePathsLayer),
        Layer.provide(T3ProjectFileLoader.layer),
      ),
    );
    const gitWorkflowLayer = GitWorkflowService.layer.pipe(
      Layer.provideMerge(vcsDriverRegistryLayer),
      Layer.provideMerge(gitVcsDriverLayer),
      Layer.provideMerge(gitManagerLayer),
    );
    const vcsProvisioningLayer = VcsProvisioningService.layer.pipe(
      Layer.provide(vcsDriverRegistryLayer),
    );
    const reviewLayer = options?.layers?.reviewService
      ? Layer.mock(ReviewService.ReviewService)({
          ...options.layers.reviewService,
        })
      : ReviewService.layer.pipe(
          Layer.provideMerge(gitVcsDriverLayer),
          Layer.provide(vcsDriverRegistryLayer),
        );
    const vcsStatusBroadcasterLayer = options?.layers?.vcsStatusBroadcaster
      ? Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
          ...options.layers.vcsStatusBroadcaster,
        })
      : VcsStatusBroadcaster.layer.pipe(Layer.provide(gitWorkflowLayer));
    const desktopTelemetryReceiverLayer = DesktopTelemetryReceiver.layerTest(
      options?.layers?.desktopTelemetryReceiver,
    );
    const resourceTelemetryLayer = ResourceTelemetry.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NativeTelemetryClient.layerTest(options?.layers?.nativeTelemetryClient),
          desktopTelemetryReceiverLayer,
          ResourceAttribution.layer,
        ),
      ),
    );

    const servedRoutesLayer = HttpRouter.serve(makeRoutesLayer, {
      disableListenLog: true,
      disableLogger: true,
    })
      .pipe(
        Layer.provide(
          Layer.succeed(HostApprovalAskpass, {
            token: "test-askpass-token",
            scriptPath: null,
            buildTerminalEnv: () => ({}),
          }),
        ),
        Layer.provide(
          Layer.mock(Keybindings.Keybindings)({
            loadConfigState: Effect.succeed({
              keybindings: [],
              issues: [],
            }),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.succeed(Stream.empty),
            ...options?.layers?.keybindings,
          }),
        ),
        Layer.provide(
          Layer.merge(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([]),
              refresh: () => Effect.succeed([]),
              refreshInstance: () => Effect.succeed([]),
              refreshStale: () => Effect.succeed([]),
              getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
                Effect.succeed(
                  makeManualOnlyProviderMaintenanceCapabilities({ provider, packageName: null }),
                ),
              setProviderMaintenanceActionState: () => Effect.succeed([]),
              streamChanges: Stream.empty,
              subscribeChanges: Effect.succeed(Stream.empty),
              ...options?.layers?.providerRegistry,
            }),
            options?.layers?.providerInstanceRegistry
              ? Layer.mock(ProviderInstanceRegistry)(options.layers.providerInstanceRegistry)
              : Layer.empty,
          ),
        ),
        Layer.provide(
          Layer.mock(ServerSettings.ServerSettingsService)({
            start: Effect.void,
            ready: Effect.void,
            getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
            updateSettings: () => Effect.succeed(DEFAULT_SERVER_SETTINGS),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.succeed(Stream.empty),
            ...options?.layers?.serverSettings,
          }),
        ),
        Layer.provide(
          Layer.mock(ExternalLauncher.ExternalLauncher)({
            resolveAvailableEditors: () => Effect.succeed([]),
            ...options?.layers?.externalLauncher,
          }),
        ),
        Layer.provide(
          Layer.mock(ProcessDiagnostics.ProcessDiagnostics)({
            read: Effect.succeed({
              serverPid: process.pid,
              readAt: TEST_EPOCH,
              processCount: 0,
              totalRssBytes: 0,
              totalCpuPercent: 0,
              processes: [],
              error: Option.none(),
            }),
            signal: (input) =>
              Effect.succeed({
                pid: input.pid,
                signal: input.signal,
                signaled: true,
                message: Option.none(),
              }),
          }),
        ),
        Layer.provide(
          Layer.mock(ProcessResourceMonitor.ProcessResourceMonitor)({
            readHistory: (input) =>
              Effect.succeed({
                readAt: TEST_EPOCH,
                windowMs: input.windowMs,
                bucketMs: input.bucketMs,
                sampleIntervalMs: 5_000,
                retainedSampleCount: 0,
                totalCpuSecondsApprox: 0,
                buckets: [],
                topProcesses: [],
                error: Option.none(),
              }),
          }),
        ),
        Layer.provide(
          Layer.mock(TraceDiagnostics.TraceDiagnostics)({
            read: () =>
              Effect.succeed({
                traceFilePath: "",
                scannedFilePaths: [],
                readAt: TEST_EPOCH,
                recordCount: 0,
                parseErrorCount: 0,
                firstSpanAt: Option.none(),
                lastSpanAt: Option.none(),
                failureCount: 0,
                interruptionCount: 0,
                slowSpanThresholdMs: 1_000,
                slowSpanCount: 0,
                logLevelCounts: {},
                topSpansByCount: [],
                slowestSpans: [],
                commonFailures: [],
                latestFailures: [],
                latestWarningAndErrorLogs: [],
                partialFailure: Option.none(),
                error: Option.none(),
              }),
          }),
        ),
        Layer.provide(gitManagerLayer),
        Layer.provide(gitVcsDriverLayer),
        Layer.provide(gitWorkflowLayer),
        Layer.provide(reviewLayer),
        Layer.provide(vcsProvisioningLayer),
        Layer.provide(
          Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({
            ...options?.layers?.sourceControlRepositoryService,
          }),
        ),
        Layer.provideMerge(vcsStatusBroadcasterLayer),
        Layer.provide(
          Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
            runForThread: () => Effect.succeed({ status: "no-script" as const }),
            ...options?.layers?.projectSetupScriptRunner,
          }),
        ),
        Layer.provide(
          Layer.mock(TerminalManager.TerminalManager)({
            ...options?.layers?.terminalManager,
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(PreviewManager.PreviewManager)({
              hasSession: () => false,
              open: () => Effect.die("PreviewManager not stubbed in this test"),
              navigate: () => Effect.die("PreviewManager not stubbed in this test"),
              resize: () => Effect.die("PreviewManager not stubbed in this test"),
              reportStatus: () => Effect.void,
              refresh: () => Effect.void,
              close: () => Effect.succeed(undefined),
              list: () => Effect.succeed({ sessions: [], serverEpoch: "test-server", revision: 0 }),
              events: Stream.empty,
              subscribeEvents: Effect.flatMap(PubSub.unbounded<PreviewEvent>(), (pubsub) =>
                PubSub.subscribe(pubsub),
              ),
            }),
            Layer.mock(PortScanner.PortDiscovery)({
              scan: () => Effect.succeed([]),
              getLatestOrScan: Effect.succeed([]),
              subscribe: () => Effect.void,
              retain: Effect.void,
              registerTerminalProcesses: () => Effect.void,
              unregisterTerminal: () => Effect.void,
            }),
            Layer.mock(VmManager.VmManager)({
              subscribeAgents: (listener) =>
                listener({ type: "snapshot", agents: [] }).pipe(Effect.as(() => {})),
              ...options?.layers?.vmManager,
            }),
            Layer.mock(VmAgentTaskScheduler.VmAgentTaskScheduler)({}),
            Layer.mock(VmAgentWorkspace.VmAgentWorkspace)({}),
            Layer.mock(VmAgentCollaboration.VmAgentCollaboration)({}),
            Layer.mock(TextGeneration.TextGeneration)({}),
            // No test thread is a custom agent, so getByThreadId resolves to
            // none; this satisfies the capability-grant lookups.
            Layer.mock(VmAgentStore)({
              getByThreadId: () => Effect.succeed(Option.none()),
            }),
            Layer.mock(VmAgentCollaborationStore)({}),
          ),
        ),
        Layer.provide(
          Layer.mock(OrchestrationEngine.OrchestrationEngineService)({
            readEvents: () => Stream.empty,
            readThreadEvents: () => Stream.empty,
            dispatch: () => Effect.succeed({ sequence: 0 }),
            streamDomainEvents: Stream.empty,
            latestSequence: Effect.succeed(0),
            ...options?.layers?.orchestrationEngine,
          }),
        ),
        Layer.provide(
          Layer.mock(ProjectionSnapshotQuery.ProjectionSnapshotQuery)({
            getCommandReadModel: () => Effect.succeed(makeDefaultOrchestrationReadModel()),
            getSnapshot: () => Effect.succeed(makeDefaultOrchestrationReadModel()),
            getShellSnapshot: () =>
              Effect.succeed({
                snapshotSequence: 0,
                projects: [],
                threads: [],
                updatedAt: "1970-01-01T00:00:00.000Z",
              }),
            getArchivedShellSnapshot: () =>
              Effect.succeed({
                snapshotSequence: 0,
                projects: [],
                threads: [],
                updatedAt: "1970-01-01T00:00:00.000Z",
              }),
            searchThreads: () => Effect.succeed({ matches: [] }),
            getSnapshotSequence: () => Effect.succeed({ snapshotSequence: 0 }),
            getProjectShellById: () => Effect.succeed(Option.none()),
            getThreadShellById: () => Effect.succeed(Option.none()),
            getThreadDetailById: () => Effect.succeed(Option.none()),
            getThreadDetailSnapshot: () => Effect.succeed(Option.none()),
            getCounts: () => Effect.succeed({ projectCount: 0, threadCount: 0 }),
            getActiveProjectByWorkspaceRoot: () => Effect.succeed(Option.none()),
            getFirstActiveThreadIdByProjectId: () => Effect.succeed(Option.none()),
            getThreadCheckpointContext: () => Effect.succeed(Option.none()),
            listAuthorizedWorkspaceRoots: () =>
              (
                options?.layers?.projectionSnapshotQuery?.getShellSnapshot?.() ??
                Effect.succeed({
                  snapshotSequence: 0,
                  projects: [],
                  threads: [],
                  updatedAt: "1970-01-01T00:00:00.000Z",
                })
              ).pipe(
                Effect.map((shell) => ({
                  snapshotSequence: shell.snapshotSequence,
                  roots: [
                    ...shell.projects.map((project) => project.workspaceRoot),
                    ...shell.threads
                      .filter((thread) => thread.worktreePath !== null)
                      .map((thread) => thread.worktreePath!),
                  ],
                })),
              ),
            ...options?.layers?.projectionSnapshotQuery,
          }),
        ),
      )
      .pipe(
        Layer.provide(
          Layer.mock(CheckpointDiffQuery.CheckpointDiffQuery)({
            getTurnDiff: () =>
              Effect.succeed({
                threadId: defaultThreadId,
                fromTurnCount: 0,
                toTurnCount: 0,
                diff: "",
              }),
            getFullThreadDiff: () =>
              Effect.succeed({
                threadId: defaultThreadId,
                fromTurnCount: 0,
                toTurnCount: 0,
                diff: "",
              }),
            ...options?.layers?.checkpointDiffQuery,
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(WebPush)({}),
            Layer.mock(AgentModeAutoAnswers)({}),
            Layer.mock(FollowUpSuggestions)({}),
            Layer.mock(PausedThreadResumer)({}),
            ThreadSubscriptionRegistryLive,
            Layer.mock(ThreadPendingWorkSignal.ThreadPendingWorkSignal)({
              publish: () => Effect.void,
              changes: Stream.empty,
              ...options?.layers?.threadPendingWorkSignal,
            }),
          ),
        ),
      );

    const appLayer = servedRoutesLayer
      .pipe(
        Layer.provide(
          Layer.mock(OrchestrationCommandReceiptRepository)({
            getByCommandId: () => Effect.succeed(Option.none()),
            upsert: () => Effect.void,
            ...options?.layers?.commandReceipts,
          }),
        ),
        Layer.provide([resourceTelemetryLayer, desktopTelemetryReceiverLayer]),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(HostVitalsMonitor.HostVitalsMonitor)({ stream: Stream.empty }),
            Layer.mock(AppUpdateService.AppUpdateService)({ stream: Stream.empty }),
          ),
        ),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(DeviceManager.DeviceManager)({}),
            Layer.mock(RelayedEnvironments.RelayedEnvironments)({
              list: Stream.make({ environments: [] }),
            }),
            Layer.mock(AgentCalls.AgentCalls)({
              changes: Stream.make({ type: "snapshot" as const, calls: [] }),
            }),
            Layer.mock(AgentMessages)({}),
            options?.vibeBoards
              ? Layer.succeed(VibeBoards, options.vibeBoards)
              : Layer.mock(VibeBoards)({
                  store: {} as VibeBoardsShape["store"],
                  git: {} as VibeBoardsShape["git"],
                }),
            // The connected-deploy route asks it for running work.
            Layer.mock(VibeScheduler)({}),
            // Agent-call voice routes read message delivery state.
            Layer.mock(ThreadWorkObligationRepository)({}),
          ),
        ),
        Layer.provide(
          Layer.mock(ImageThumbnails.ImageThumbnails)({
            thumbnail: () => Effect.succeed(null),
            favicon: () => Effect.succeed(null),
            ...options?.layers?.imageThumbnails,
          }),
        ),
        Layer.provide(
          Layer.mock(ProjectFolderRemoval.ProjectFolderRemoval)({
            ...options?.layers?.projectFolderRemoval,
          }),
        ),
        Layer.provide(
          Layer.mock(ProjectFolderUsage.ProjectFolderUsage)({
            stream: Stream.empty,
            refresh: () => Effect.void,
            ...options?.layers?.projectFolderUsage,
          }),
        ),
        Layer.provide(
          Layer.mock(DatabaseCompaction.DatabaseStorage)({
            ...options?.layers?.databaseStorage,
          }),
        ),
        Layer.provide(
          options?.layers?.globalStandingRules
            ? Layer.succeed(GlobalStandingRules, options.layers.globalStandingRules)
            : Layer.empty,
        ),
        Layer.provide(
          Layer.mock(BrowserTraceCollector.BrowserTraceCollector)({
            record: () => Effect.void,
            ...options?.layers?.browserTraceCollector,
          }),
        ),
        Layer.provide(
          Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({
            publish: (event) => Effect.succeed({ ...(event as any), sequence: 1 }),
            snapshot: Effect.succeed({ sequence: 0, events: [] }),
            subscribe: PubSub.unbounded<any>().pipe(Effect.flatMap(PubSub.subscribe)),
            stream: Stream.empty,
            ...options?.layers?.serverLifecycleEvents,
          }),
        ),
        Layer.provide(
          Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({
            awaitCommandReady: Effect.void,
            markHttpListening: Effect.void,
            enqueueCommand: (effect) => effect,
            ...options?.layers?.serverRuntimeStartup,
          }),
        ),
        Layer.provide(
          Layer.mock(BackgroundPolicy.BackgroundPolicy)({
            reportClientActivity: () => Effect.void,
            removeRpcClient: () => Effect.void,
            registerConnection: () => Effect.void,
            reportHostPowerState: () => Effect.void,
            snapshot: Effect.succeed({
              hostPower: {
                source: "unknown",
                idle: "unknown",
                idleSeconds: null,
                locked: "unknown",
                suspended: false,
                onBattery: "unknown",
                lowPowerMode: "unknown",
                thermalState: "unknown",
                stale: true,
                updatedAt: TEST_EPOCH,
              },
              leases: [],
              activeForegroundLeaseCount: 0,
              activeScopeKeys: [],
              shouldRunOpportunisticWork: false,
              updatedAt: TEST_EPOCH,
            }),
            streamChanges: Stream.empty,
            subscribe: Effect.succeed({
              latest: {
                hostPower: {
                  source: "unknown",
                  idle: "unknown",
                  idleSeconds: null,
                  locked: "unknown",
                  suspended: false,
                  onBattery: "unknown",
                  lowPowerMode: "unknown",
                  thermalState: "unknown",
                  stale: true,
                  updatedAt: TEST_EPOCH,
                },
                leases: [],
                activeForegroundLeaseCount: 0,
                activeScopeKeys: [],
                shouldRunOpportunisticWork: false,
                updatedAt: TEST_EPOCH,
              },
              changes: Stream.empty,
            }),
            hasDemand: () => Effect.succeed(false),
            shouldRunScopeWork: () => Effect.succeed(false),
            shouldRunOpportunisticWork: Effect.succeed(false),
          }),
        ),
        Layer.provide(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(testEnvironmentDescriptor.environmentId),
            getDescriptor: Effect.succeed(testEnvironmentDescriptor),
            ...options?.layers?.serverEnvironment,
          }),
        ),
        Layer.provide(
          Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
            resolve: () => Effect.succeed(null),
            ...options?.layers?.repositoryIdentityResolver,
          }),
        ),
        Layer.provideMerge(makeAuthTestLayer()),
        Layer.provide(ChatHistoryCleanup.layer.pipe(Layer.provide(SqlitePersistenceMemory))),
        Layer.provideMerge(ServerSecretStore.layer),
        Layer.provide(workspaceAndProjectServicesLayer),
        Layer.provideMerge(FetchHttpClient.layer),
      )
      .pipe(Layer.provide(HttpResponseCompression.layerNode), Layer.provide(layerConfig));

    yield* Layer.build(appLayer);
    return config;
  });

const parseSessionCookieFromWsUrl = (
  wsUrl: string,
): { readonly cookie: string | null; readonly url: string } => {
  const next = new URL(wsUrl);
  const cookie = next.hash.startsWith("#cookie=")
    ? decodeURIComponent(next.hash.slice("#cookie=".length))
    : null;
  next.hash = "";
  return {
    cookie,
    url: next.toString(),
  };
};

const wsRpcProtocolLayer = (wsUrl: string) => {
  const { cookie, url } = parseSessionCookieFromWsUrl(wsUrl);
  const webSocketConstructorLayer = Layer.succeed(
    Socket.WebSocketConstructor,
    (socketUrl, protocols) =>
      new NodeSocket.NodeWS.WebSocket(
        socketUrl,
        protocols,
        cookie ? { headers: { cookie } } : undefined,
      ) as unknown as globalThis.WebSocket,
  );

  return RpcClient.layerProtocolSocket().pipe(
    Layer.provide(Socket.layerWebSocket(url).pipe(Layer.provide(webSocketConstructorLayer))),
    Layer.provide(RpcSerialization.layerJson),
  );
};

const makeWsRpcClient = RpcClient.make(WsRpcGroup);
type WsRpcClient =
  typeof makeWsRpcClient extends Effect.Effect<infer Client, any, any> ? Client : never;

const withWsRpcClient = <A, E, R>(
  wsUrl: string,
  f: (client: WsRpcClient) => Effect.Effect<A, E, R>,
) => makeWsRpcClient.pipe(Effect.flatMap(f), Effect.provide(wsRpcProtocolLayer(wsUrl)));

/** The board as the app receives it: patches over the socket, put back together. */
const watchVibeBoard = (client: WsRpcClient, projectId: ProjectId) => {
  const receiver = createVibeBoardReceiver();
  return client[WS_METHODS.vibeBoardSubscribe](receiver.request({ projectId })).pipe(
    Stream.map(receiver.receive),
    Stream.filter((snapshot) => snapshot !== null),
  );
};

const appendSessionCookieToWsUrl = (url: string, sessionCookieHeader: string) => {
  const isAbsoluteUrl = /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(url);
  const next = new URL(url, "http://localhost");
  next.hash = `cookie=${encodeURIComponent(sessionCookieHeader)}`;
  return isAbsoluteUrl ? next.toString() : `${next.pathname}${next.search}${next.hash}`;
};

const getHttpServerUrl = (pathname = "") =>
  Effect.gen(function* () {
    const server = yield* HttpServer.HttpServer;
    const address = server.address as HttpServer.TcpAddress;
    return `http://127.0.0.1:${address.port}${pathname}`;
  });

const bootstrapBrowserSession = (
  credential = defaultDesktopBootstrapToken,
  options?: {
    readonly headers?: Record<string, string>;
  },
) =>
  Effect.gen(function* () {
    const bootstrapUrl = yield* getHttpServerUrl("/api/auth/browser-session");
    const response = yield* fetchEffect(bootstrapUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...options?.headers,
      },
      body: jsonRequestBody({
        credential,
      }),
    });
    const body = yield* responseJsonEffect<{
      readonly authenticated: boolean;
      readonly sessionMethod: string;
      readonly expiresAt: string;
    }>(response);
    return {
      response,
      body,
      cookie: response.headers["set-cookie"],
    };
  });

const exchangeAccessToken = (
  credential = defaultDesktopBootstrapToken,
  options?: {
    readonly headers?: Record<string, string>;
    readonly scope?: string;
    readonly clientMetadata?: {
      readonly label?: string;
      readonly deviceType?: string;
      readonly os?: string;
    };
  },
) =>
  Effect.gen(function* () {
    const tokenUrl = yield* getHttpServerUrl("/oauth/token");
    const response = yield* fetchEffect(tokenUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...options?.headers,
      },
      body: new URLSearchParams({
        grant_type: AuthTokenExchangeGrantType,
        subject_token: credential,
        subject_token_type: AuthEnvironmentBootstrapTokenType,
        requested_token_type: AuthAccessTokenType,
        scope: options?.scope ?? AuthAdministrativeScopes.join(" "),
        ...(options?.clientMetadata?.label ? { client_label: options.clientMetadata.label } : {}),
        ...(options?.clientMetadata?.deviceType
          ? { client_device_type: options.clientMetadata.deviceType }
          : {}),
        ...(options?.clientMetadata?.os ? { client_os: options.clientMetadata.os } : {}),
      }).toString(),
    });
    const body = yield* responseJsonEffect<{
      readonly access_token?: string;
      readonly issued_token_type?: string;
      readonly token_type?: string;
      readonly expires_in?: number;
      readonly scope?: string;
      readonly _tag?: string;
      readonly code?: string;
      readonly reason?: string;
      readonly traceId?: string;
    }>(response);
    return {
      response,
      body,
    };
  });

const makeDpopProof = (input: {
  readonly method: string;
  readonly url: string;
  readonly iat: number;
  readonly accessToken?: string;
  readonly jti?: string;
  readonly privateKey?: NodeCrypto.KeyObject;
  readonly publicJwk?: DpopPublicJwk;
}) => {
  const keyPair =
    input.privateKey && input.publicJwk
      ? { privateKey: input.privateKey, publicJwk: input.publicJwk }
      : (() => {
          const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", {
            namedCurve: "P-256",
          });
          return { privateKey, publicJwk: publicKey.export({ format: "jwk" }) as DpopPublicJwk };
        })();
  const header = Buffer.from(
    JSON.stringify({
      typ: "dpop+jwt",
      alg: "ES256",
      jwk: keyPair.publicJwk,
    }),
  ).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      htm: input.method,
      htu: input.url,
      jti: input.jti ?? "proof-1",
      iat: input.iat,
      ...(input.accessToken ? { ath: computeDpopAccessTokenHash(input.accessToken) } : {}),
    }),
  ).toString("base64url");
  const signature = NodeCrypto.sign("sha256", Buffer.from(`${header}.${payload}`), {
    key: keyPair.privateKey,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  return {
    proof: `${header}.${payload}.${signature}`,
    thumbprint: computeDpopJwkThumbprint(keyPair.publicJwk),
    privateKey: keyPair.privateKey,
    publicJwk: keyPair.publicJwk,
  };
};

const _decodeCompactJwtPayload = <A>(token: string): A => {
  const encodedPayload = token.split(".")[1];
  if (!encodedPayload) {
    throw new Error("JWT does not contain a payload.");
  }
  return JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")) as A;
};

class AuthenticationGetterError extends Data.TaggedError("AuthenticationGetterError")<{
  readonly message: string;
}> {}

class TestHttpRequestError extends Data.TaggedError("TestHttpRequestError")<{
  readonly cause: unknown;
}> {}

const testRequestUrl = (input: Parameters<typeof fetch>[0]): string => {
  const value = input.toString();
  if (!/^https?:\/\//i.test(value)) {
    return value;
  }
  const url = new URL(value);
  return `${url.pathname}${url.search}`;
};

const fetchEffect = (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const request = HttpClientRequest.make((init?.method ?? "GET") as "GET" | "POST")(
    testRequestUrl(input),
    {
      headers: init?.headers as Record<string, string> | undefined,
    },
  ).pipe(
    typeof init?.body === "string"
      ? HttpClientRequest.bodyText(
          init.body,
          (init.headers as Record<string, string> | undefined)?.["content-type"] ??
            "application/json",
        )
      : (request) => request,
  );
  const effect = HttpClient.execute(request);
  return (
    init?.redirect === "manual"
      ? effect.pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }))
      : effect
  ).pipe(Effect.mapError((cause) => new TestHttpRequestError({ cause })));
};

const jsonRequestBody = (value: unknown): string => {
  return JSON.stringify(value);
};

const responseJsonEffect = <A>(response: HttpClientResponse.HttpClientResponse) =>
  response.json.pipe(
    Effect.map((json) => json as A),
    Effect.mapError((cause) => new TestHttpRequestError({ cause })),
  );

const responseOk = (response: HttpClientResponse.HttpClientResponse) =>
  response.status >= 200 && response.status < 300;

const getAuthenticatedSessionCookieHeader = (credential = defaultDesktopBootstrapToken) =>
  Effect.gen(function* () {
    const { response, cookie } = yield* bootstrapBrowserSession(credential);
    if (!responseOk(response)) {
      return yield* new AuthenticationGetterError({
        message: `Expected bootstrap session response to succeed, got ${response.status}`,
      });
    }

    if (!cookie) {
      return yield* new AuthenticationGetterError({
        message: "Expected bootstrap session response to set a cookie.",
      });
    }

    return cookie.split(";")[0] ?? cookie;
  });

const getAuthenticatedBearerSessionToken = (credential = defaultDesktopBootstrapToken) =>
  Effect.gen(function* () {
    const { response, body } = yield* exchangeAccessToken(credential);
    if (!responseOk(response)) {
      return yield* new AuthenticationGetterError({
        message: `Expected bearer bootstrap response to succeed, got ${response.status}`,
      });
    }

    if (!body.access_token) {
      return yield* new AuthenticationGetterError({
        message: "Expected token exchange response to include an access token.",
      });
    }

    return body.access_token;
  });

const extractSessionTokenFromSetCookie = (cookieHeader: string): string => {
  const [nameValue] = cookieHeader.split(";", 1);
  const token = nameValue?.split("=", 2)[1];
  if (!token) {
    throw new Error("Expected session cookie header to contain a token value.");
  }
  return token;
};

const splitHeaderTokens = (value: string | null | undefined) =>
  (value ?? "")
    .split(",")
    .map((token) => token.trim())
    .filter((token) => token.length > 0)
    .toSorted();

const assertBrowserApiCorsResponseHeaders = (
  headers: Readonly<Record<string, string | undefined>>,
  options?: {
    readonly origin?: string;
    readonly credentials?: boolean;
  },
) => {
  assert.equal(headers["access-control-allow-origin"], options?.origin ?? "*");
  assert.equal(
    headers["access-control-allow-credentials"],
    options?.credentials ? "true" : undefined,
  );
};

const assertBrowserApiCorsPreflightHeaders = (
  headers: Readonly<Record<string, string | undefined>>,
  options?: {
    readonly origin?: string;
    readonly credentials?: boolean;
  },
) => {
  assertBrowserApiCorsResponseHeaders(headers, options);
  assert.deepEqual(splitHeaderTokens(headers["access-control-allow-methods"] ?? null), [
    "GET",
    "HEAD",
    "OPTIONS",
    "POST",
  ]);
  assert.deepEqual(splitHeaderTokens(headers["access-control-allow-headers"]), [
    "authorization",
    "b3",
    "content-type",
    "dpop",
    "if-modified-since",
    "if-none-match",
    "if-range",
    "range",
    "traceparent",
  ]);
};
const crossOriginClientOrigin = "http://remote-client.test:3773";

const getWsServerUrl = (
  pathname = "",
  options?: { authenticated?: boolean; credential?: string },
) =>
  Effect.gen(function* () {
    const server = yield* HttpServer.HttpServer;
    const address = server.address as HttpServer.TcpAddress;
    const baseUrl = `ws://127.0.0.1:${address.port}${pathname}`;
    if (options?.authenticated === false) {
      return baseUrl;
    }
    return appendSessionCookieToWsUrl(
      baseUrl,
      yield* getAuthenticatedSessionCookieHeader(options?.credential),
    );
  });

it.layer(NodeServices.layer)("server router seam", (it) => {
  it.effect("serves static index content for GET / when staticDir is configured", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const staticDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-router-static-" });
      const indexPath = path.join(staticDir, "index.html");
      yield* fileSystem.writeFileString(indexPath, "<html>router-static-ok</html>");

      yield* buildAppUnderTest({ config: { staticDir } });

      const response = yield* HttpClient.get("/");
      assert.equal(response.status, 200);
      assert.equal(response.headers["cache-control"], "no-store, max-age=0");
      assert.equal(response.headers["x-content-type-options"], "nosniff");
      assert.include(yield* response.text, "router-static-ok");
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("serves hashed bundles immutably and keeps missing assets as real 404s", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const staticDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-router-assets-" });
      yield* fileSystem.writeFileString(
        path.join(staticDir, "index.html"),
        "<html>router-static-shell</html>",
      );
      yield* fileSystem.makeDirectory(path.join(staticDir, "assets"));
      yield* fileSystem.writeFileString(
        path.join(staticDir, "assets", "index-current.js"),
        "globalThis.__staticBundleLoaded = true;",
      );

      yield* buildAppUnderTest({ config: { staticDir } });

      const bundleResponse = yield* HttpClient.get("/assets/index-current.js");
      assert.equal(bundleResponse.status, 200);
      assert.equal(bundleResponse.headers["cache-control"], "public, max-age=31536000, immutable");
      assert.include(yield* bundleResponse.text, "__staticBundleLoaded");

      const missingBundleResponse = yield* HttpClient.get("/assets/index-retired.js");
      assert.equal(missingBundleResponse.status, 404);
      assert.equal(missingBundleResponse.headers["cache-control"], "no-store, max-age=0");
      assert.notInclude(yield* missingBundleResponse.text, "router-static-shell");
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "still serves an earlier version's files to a page that was open during an update",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const staticDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-router-kept-" });
        yield* fileSystem.makeDirectory(path.join(staticDir, "assets"));
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-router-kept-base-",
        });
        const config = yield* buildAppUnderTest({ config: { staticDir, baseDir } });
        const retainedDir = retainedAssetsDir(config.stateDir);
        yield* fileSystem.makeDirectory(retainedDir, { recursive: true });
        const script = `export const panel = "${"panel ".repeat(200)}";`;
        yield* fileSystem.writeFile(
          path.join(retainedDir, "panel-old.js.br"),
          NodeZlib.brotliCompressSync(script),
        );
        const url = yield* getHttpServerUrl("/assets/panel-old.js");
        for (const encoding of ["br", "identity"]) {
          const response = yield* fetchEffect(url, { headers: { "accept-encoding": encoding } });
          assert.equal(response.status, 200);
          assert.include(response.headers["content-type"], "javascript");
          assert.equal(response.headers["cache-control"], "public, max-age=31536000, immutable");
          assert.equal(yield* response.text, script);
        }
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("serves push workers and manifests with updatable caching and correct MIME types", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const staticDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-push-static-" });
      yield* fileSystem.writeFileString(
        path.join(staticDir, "web-push-worker.js"),
        "self.addEventListener('push', () => {});",
      );
      yield* fileSystem.writeFileString(
        path.join(staticDir, "manifest.webmanifest"),
        '{"name":"Solla Code","display":"standalone"}',
      );
      yield* buildAppUnderTest({ config: { staticDir } });
      const worker = yield* HttpClient.get("/web-push-worker.js");
      assert.equal(worker.status, 200);
      assert.include(worker.headers["content-type"], "javascript");
      assert.notInclude(worker.headers["cache-control"], "immutable");
      assert.include(yield* worker.text, "addEventListener");
      const manifest = yield* HttpClient.get("/manifest.webmanifest");
      assert.equal(manifest.status, 200);
      assert.include(manifest.headers["content-type"], "manifest+json");
      assert.notInclude(manifest.headers["cache-control"], "immutable");
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("serves SPA fallbacks without allowing Safari to cache the app shell", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const staticDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-router-spa-" });
      yield* fileSystem.writeFileString(
        path.join(staticDir, "index.html"),
        "<html>spa-shell</html>",
      );

      yield* buildAppUnderTest({ config: { staticDir } });

      const response = yield* HttpClient.get("/threads/example");
      assert.equal(response.status, 200);
      assert.equal(response.headers["cache-control"], "no-store, max-age=0");
      assert.include(yield* response.text, "spa-shell");
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("redirects to dev URL when configured", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        config: { devUrl: new URL("http://127.0.0.1:5173") },
      });

      const url = yield* getHttpServerUrl("/foo/bar?token=test-token");
      const response = yield* fetchEffect(url, { redirect: "manual" });

      assert.equal(response.status, 302);
      assert.equal(response.headers.location, "http://127.0.0.1:5173/foo/bar?token=test-token");
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("serves the public environment descriptor without requiring auth", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const url = yield* getHttpServerUrl("/.well-known/t3/environment");
      const response = yield* fetchEffect(url);
      const body = yield* responseJsonEffect<typeof testEnvironmentDescriptor>(response);

      assert.equal(response.status, 200);
      assert.deepEqual(body, testEnvironmentDescriptor);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("compresses large JSON responses through the composed routes", () =>
    Effect.gen(function* () {
      const descriptor = {
        ...testEnvironmentDescriptor,
        label: "Test environment".repeat(100),
      };
      yield* buildAppUnderTest({
        layers: {
          serverEnvironment: {
            getDescriptor: Effect.succeed(descriptor),
          },
        },
      });

      const url = yield* getHttpServerUrl("/.well-known/t3/environment");
      const response = yield* fetchEffect(url, {
        headers: {
          "accept-encoding": "gzip",
        },
      });
      const body = yield* responseJsonEffect<typeof descriptor>(response);

      assert.equal(response.status, 200);
      assert.equal(response.headers["content-encoding"], "gzip");
      assert.equal(response.headers.vary, "Accept-Encoding");
      assert.deepEqual(body, descriptor);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("compresses the web app's scripts and keeps them cacheable", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const staticDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-router-gzip-" });
      yield* fileSystem.makeDirectory(path.join(staticDir, "assets"));
      const script = `export const chat = "${"chat view ".repeat(500)}";\n`;
      yield* fileSystem.writeFileString(path.join(staticDir, "assets", "ChatView-abc.js"), script);
      yield* buildAppUnderTest({ config: { staticDir } });

      const url = yield* getHttpServerUrl("/assets/ChatView-abc.js");
      const response = yield* fetchEffect(url, { headers: { "accept-encoding": "gzip" } });

      assert.equal(response.status, 200);
      assert.equal(response.headers["content-encoding"], "gzip");
      assert.equal(response.headers["cache-control"], "public, max-age=31536000, immutable");
      assert.equal(yield* response.text, script);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("answers an unchanged icon with 304 instead of the whole file", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const staticDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-router-etag-" });
      yield* fileSystem.writeFile(path.join(staticDir, "favicon.ico"), new Uint8Array(4096));
      yield* buildAppUnderTest({ config: { staticDir } });

      const url = yield* getHttpServerUrl("/favicon.ico");
      const first = yield* fetchEffect(url);
      assert.equal(first.status, 200);
      assert.equal(first.headers["cache-control"], "no-cache");
      const etag = first.headers["etag"] ?? "";
      assert.notEqual(etag, "");

      const again = yield* fetchEffect(url, { headers: { "if-none-match": etag } });
      assert.equal(again.status, 304);
      assert.equal((yield* again.text).length, 0);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("sends the build's Brotli copy of a hashed asset to browsers that accept it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const staticDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-router-br-" });
      yield* fileSystem.makeDirectory(path.join(staticDir, "assets"));
      const script = `export const chat = "${"chat view ".repeat(500)}";\n`;
      const scriptPath = path.join(staticDir, "assets", "ChatView-abc.js");
      yield* fileSystem.writeFileString(scriptPath, script);
      yield* fileSystem.writeFile(
        `${scriptPath}.br`,
        new Uint8Array(NodeZlib.brotliCompressSync(Buffer.from(script))),
      );
      yield* buildAppUnderTest({ config: { staticDir } });

      const url = yield* getHttpServerUrl("/assets/ChatView-abc.js");
      const brotli = yield* fetchEffect(url, { headers: { "accept-encoding": "gzip, br" } });
      assert.equal(brotli.status, 200);
      assert.equal(brotli.headers["content-encoding"], "br");
      assert.equal(brotli.headers["vary"], "Accept-Encoding");
      assert.equal(brotli.headers["cache-control"], "public, max-age=31536000, immutable");
      assert.equal(yield* brotli.text, script);

      // Without br (a plain-http LAN page never offers it) the gzip path still applies.
      const gzip = yield* fetchEffect(url, { headers: { "accept-encoding": "gzip" } });
      assert.equal(gzip.headers["content-encoding"], "gzip");
      assert.equal(yield* gzip.text, script);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("includes CORS headers on public environment descriptor responses", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const url = yield* getHttpServerUrl("/.well-known/t3/environment");
      const response = yield* fetchEffect(url, {
        headers: {
          origin: crossOriginClientOrigin,
        },
      });
      const body = yield* responseJsonEffect<typeof testEnvironmentDescriptor>(response);

      assert.equal(response.status, 200);
      assertBrowserApiCorsResponseHeaders(response.headers);
      assert.deepEqual(body, testEnvironmentDescriptor);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("reports unauthenticated session state without requiring auth", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const url = yield* getHttpServerUrl("/api/auth/session");
      const response = yield* fetchEffect(url);
      const body = yield* responseJsonEffect<{
        readonly authenticated: boolean;
        readonly auth: {
          readonly policy: string;
          readonly bootstrapMethods: ReadonlyArray<string>;
          readonly sessionMethods: ReadonlyArray<string>;
          readonly sessionCookieName: string;
        };
      }>(response);

      assert.equal(response.status, 200);
      assert.equal(body.authenticated, false);
      assert.equal(body.auth.policy, "desktop-managed-local");
      assert.deepEqual(body.auth.bootstrapMethods, ["desktop-bootstrap"]);
      assert.deepEqual(body.auth.sessionMethods, [
        "browser-session-cookie",
        "bearer-access-token",
        "dpop-access-token",
      ]);
      // Desktop, so port-scoped: instances scan for a free port and share
      // 127.0.0.1, and cookies are not scoped by port.
      assert.isTrue(body.auth.sessionCookieName.startsWith("t3_session_"));
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("accepts bounded iOS page lifecycle reports from a paired browser", () =>
    Effect.gen(function* () {
      const { records, traced } = yield* recordServerTrace;
      yield* traced(buildAppUnderTest());
      const { cookie } = yield* bootstrapBrowserSession();
      const url = yield* getHttpServerUrl(WEB_PAGE_LIFECYCLE_PATH);
      const report = {
        page: { version: "0.1.970", startedAt: 1_800_000_000_000, events: [] },
        previous: null,
        previousStorage: "none",
        navigation: "navigate",
        standalone: true,
        discarded: null,
        recoveryMarker: false,
      } satisfies WebPageLifecycleReport;
      const headers = { "content-type": "application/json", cookie: cookie?.split(";")[0] ?? "" };
      const accepted = yield* fetchEffect(url, {
        method: "POST",
        headers,
        body: jsonRequestBody(report),
      });
      assert.equal(accepted.status, 204);
      const lastError = {
        kind: "script-error",
        elapsedMs: 12,
        name: "QuotaExceededError",
        message: "Storage quota exceeded",
        route: "/$environmentId/$threadId",
        frame: { bundle: "index.js", line: 7, column: 23 },
      } as const;
      const crash = {
        ...report,
        phase: "error",
        page: { ...report.page, events: [{ kind: lastError.kind, elapsedMs: 12 }], lastError },
      } satisfies WebPageLifecycleReport;
      const immediate = yield* fetchEffect(url, {
        method: "POST",
        headers,
        body: jsonRequestBody({
          ...crash,
          page: { ...crash.page, lastError: { ...lastError, stack: "private" } },
        }),
      });
      assert.equal(immediate.status, 204);
      for (const invalidField of [
        { message: "private" },
        { name: "x".repeat(49) },
        { route: "/env/thread" },
        { frame: { bundle: "/assets/index.js" } },
        { frame: { bundle: "index.js", line: -1 } },
      ]) {
        const malformed = yield* fetchEffect(url, {
          method: "POST",
          headers,
          body: jsonRequestBody({
            ...crash,
            page: { ...crash.page, lastError: { ...lastError, ...invalidField } },
          }),
        });
        assert.equal(malformed.status, 400);
      }
      const interaction = {
        rootInert: true,
        rootAriaHidden: true,
        visibleModals: 0,
        htmlScrollLocked: false,
        bodyScrollLocked: true,
        htmlPointerBlocked: false,
        bodyPointerBlocked: false,
        route: "/$environmentId/$threadId",
      } as const;
      const stalls = { count: 1, worstMs: 5_200, recentMs: 5_200, elapsedMs: 6_200, interaction };
      const recovery = {
        ...report,
        phase: "stall",
        page: { ...report.page, stalls },
        previous: { ...report.page, departureInteraction: interaction },
        previousStorage: "standalone",
      } satisfies WebPageLifecycleReport;
      const recovered = yield* fetchEffect(url, {
        method: "POST",
        headers,
        body: jsonRequestBody({
          ...recovery,
          page: {
            ...recovery.page,
            stalls: { ...stalls, interaction: { ...interaction, label: "private" } },
          },
        }),
      });
      assert.equal(recovered.status, 204);
      for (const invalid of [
        { stalls: { ...stalls, count: 10_000 } },
        { stalls: { ...stalls, recentMs: -1 } },
        { stalls: { ...stalls, worstMs: 600_001 } },
        { stalls: { ...stalls, interaction: { ...interaction, route: "/private" } } },
        { departureInteraction: { ...interaction, visibleModals: 100 } },
        { departureInteraction: { ...interaction, rootInert: "true" } },
      ]) {
        const malformed = yield* fetchEffect(url, {
          method: "POST",
          headers,
          body: jsonRequestBody({ ...report, page: { ...report.page, ...invalid } }),
        });
        assert.equal(malformed.status, 400);
      }
      const tracedReports = records.flatMap(({ attributes }) => {
        const value = attributes["web.page_lifecycle"];
        return typeof value === "string" ? [JSON.parse(value)] : [];
      });
      assert.deepEqual(tracedReports, [report, crash, recovery]);
      const invalid = yield* fetchEffect(url, {
        method: "POST",
        headers,
        body: jsonRequestBody({ ...report, navigation: "not a browser navigation" }),
      });
      assert.equal(invalid.status, 400);
      const oversized = yield* fetchEffect(url, {
        method: "POST",
        headers,
        body: jsonRequestBody({ ...report, excess: "x".repeat(WEB_PAGE_LIFECYCLE_MAX_BODY_BYTES) }),
      });
      assert.equal(oversized.status, 413);
      const unauthenticated = yield* fetchEffect(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: jsonRequestBody(report),
      });
      assert.equal(unauthenticated.status, 401);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("bootstraps a browser session and authenticates the session endpoint via cookie", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const {
        response: bootstrapResponse,
        body: bootstrapBody,
        cookie: setCookie,
      } = yield* bootstrapBrowserSession();

      assert.equal(bootstrapResponse.status, 200);
      assert.equal(bootstrapBody.authenticated, true);
      assert.equal(bootstrapBody.sessionMethod, "browser-session-cookie");
      assert.isUndefined((bootstrapBody as { readonly sessionToken?: string }).sessionToken);
      assert.isDefined(setCookie);

      const sessionUrl = yield* getHttpServerUrl("/api/auth/session");
      const sessionResponse = yield* fetchEffect(sessionUrl, {
        headers: {
          cookie: setCookie?.split(";")[0] ?? "",
        },
      });
      const sessionBody = yield* responseJsonEffect<{
        readonly authenticated: boolean;
        readonly sessionMethod?: string;
      }>(sessionResponse);

      assert.equal(sessionResponse.status, 200);
      assert.equal(sessionBody.authenticated, true);
      assert.equal(sessionBody.sessionMethod, "browser-session-cookie");
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("exchanges a bootstrap grant for a scoped bearer access token", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const { response: tokenResponse, body: tokenBody } = yield* exchangeAccessToken();

      assert.equal(tokenResponse.status, 200);
      assert.equal(tokenBody.issued_token_type, AuthAccessTokenType);
      assert.equal(tokenBody.token_type, "Bearer");
      assert.equal(tokenBody.scope, AuthAdministrativeScopes.join(" "));
      assert.equal(typeof tokenBody.access_token, "string");

      const sessionUrl = yield* getHttpServerUrl("/api/auth/session");
      const sessionResponse = yield* fetchEffect(sessionUrl, {
        headers: {
          authorization: `Bearer ${tokenBody.access_token ?? ""}`,
        },
      });
      const sessionBody = yield* responseJsonEffect<{
        readonly authenticated: boolean;
        readonly sessionMethod?: string;
        readonly scopes?: ReadonlyArray<string>;
      }>(sessionResponse);

      assert.equal(sessionResponse.status, 200);
      assert.equal(sessionBody.authenticated, true);
      assert.equal(sessionBody.sessionMethod, "bearer-access-token");
      assert.deepEqual(sessionBody.scopes, [...AuthAdministrativeScopes]);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("persists token exchange client display metadata for authorized-client listings", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        config: {
          host: "0.0.0.0",
        },
      });

      const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
      const pairingResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: ownerCookie,
        },
        body: yield* HttpBody.json({}),
      });
      const pairingBody = (yield* pairingResponse.json) as {
        readonly credential: string;
      };

      const { response } = yield* exchangeAccessToken(pairingBody.credential, {
        headers: {
          "user-agent": "undici",
        },
        scope: "orchestration:read orchestration:operate terminal:operate review:write",
        clientMetadata: {
          label: "Solla Code on iPhone",
          deviceType: "mobile",
          os: "iOS",
        },
      });

      const clientsResponse = yield* HttpClient.get("/api/auth/clients", {
        headers: {
          cookie: ownerCookie,
        },
      });
      const clients = (yield* clientsResponse.json) as ReadonlyArray<{
        readonly current: boolean;
        readonly client: {
          readonly label?: string;
          readonly deviceType: string;
          readonly ipAddress?: string;
          readonly os?: string;
          readonly userAgent?: string;
        };
      }>;
      const mobileClient = clients.find((client) => !client.current);

      assert.equal(pairingResponse.status, 200);
      assert.equal(response.status, 200);
      assert.equal(clientsResponse.status, 200);
      assert.deepInclude(mobileClient?.client, {
        label: "Solla Code on iPhone",
        deviceType: "mobile",
        os: "iOS",
        ipAddress: "127.0.0.1",
        userAgent: "undici",
      });
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "exchanges a bootstrap credential for a DPoP-bound access token without bearer downgrade",
    () =>
      Effect.gen(function* () {
        yield* buildAppUnderTest();

        const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
        const credentialResponse = yield* HttpClient.post("/api/auth/pairing-token", {
          headers: { cookie: ownerCookie },
          body: yield* HttpBody.json({}),
        });
        const credential = (yield* credentialResponse.json) as { readonly credential: string };
        const tokenUrl = yield* getHttpServerUrl("/oauth/token");
        const now = yield* DateTime.now;
        const tokenProof = makeDpopProof({
          method: "POST",
          url: tokenUrl,
          iat: Math.floor(now.epochMilliseconds / 1_000),
          jti: "token-exchange-proof",
        });
        const tokenResponse = yield* fetchEffect(tokenUrl, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            dpop: tokenProof.proof,
          },
          body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
            subject_token: credential.credential,
            subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
            requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
            scope: "orchestration:read orchestration:operate terminal:operate review:write",
          }).toString(),
        });
        const token = yield* responseJsonEffect<{
          readonly access_token: string;
          readonly token_type: string;
        }>(tokenResponse);

        assert.equal(tokenResponse.status, 200);
        assert.equal(tokenResponse.headers["cache-control"], "no-store");
        assert.equal(token.token_type, "DPoP");

        const sessionUrl = yield* getHttpServerUrl("/api/auth/session");
        const bearerResponse = yield* fetchEffect(sessionUrl, {
          headers: { authorization: `Bearer ${token.access_token}` },
        });
        const bearerState = yield* responseJsonEffect<{ readonly authenticated: boolean }>(
          bearerResponse,
        );
        assert.equal(bearerState.authenticated, false);

        const sessionProof = makeDpopProof({
          method: "GET",
          url: sessionUrl,
          iat: Math.floor(now.epochMilliseconds / 1_000),
          jti: "session-proof",
          accessToken: token.access_token,
          privateKey: tokenProof.privateKey,
          publicJwk: tokenProof.publicJwk,
        });
        const dpopResponse = yield* fetchEffect(sessionUrl, {
          headers: {
            authorization: `DPoP ${token.access_token}`,
            dpop: sessionProof.proof,
          },
        });
        const dpopState = yield* responseJsonEffect<{
          readonly authenticated: boolean;
          readonly sessionMethod?: string;
        }>(dpopResponse);
        assert.equal(dpopState.authenticated, true);
        assert.equal(dpopState.sessionMethod, "dpop-access-token");
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("rejects replayed DPoP proofs across token exchanges", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
      const firstCredentialResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: ownerCookie,
        },
        body: yield* HttpBody.json({}),
      });
      const firstCredential = (yield* firstCredentialResponse.json) as {
        readonly credential: string;
      };
      const secondCredentialResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: ownerCookie,
        },
        body: yield* HttpBody.json({}),
      });
      const secondCredential = (yield* secondCredentialResponse.json) as {
        readonly credential: string;
      };
      const tokenUrl = yield* getHttpServerUrl("/oauth/token");
      const now = yield* DateTime.now;
      const dpop = makeDpopProof({
        method: "POST",
        url: tokenUrl,
        iat: Math.floor(now.epochMilliseconds / 1_000),
      });

      const firstBootstrap = yield* exchangeAccessToken(firstCredential.credential, {
        headers: {
          dpop: dpop.proof,
        },
        scope: "orchestration:read orchestration:operate terminal:operate review:write",
      });
      const replayBootstrap = yield* exchangeAccessToken(secondCredential.credential, {
        headers: {
          dpop: dpop.proof,
        },
        scope: "orchestration:read orchestration:operate terminal:operate review:write",
      });

      assert.equal(firstBootstrap.response.status, 200);
      assert.equal(replayBootstrap.response.status, 401);
      assert.equal(replayBootstrap.body._tag, "EnvironmentAuthInvalidError");
      assert.equal(replayBootstrap.body.code, "auth_invalid");
      assert.equal(replayBootstrap.body.reason, "invalid_credential");
      assert.equal(typeof replayBootstrap.body.traceId, "string");
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "honors rightmost forwarded host headers from a trusted loopback proxy when validating token exchange DPoP URLs",
    () =>
      Effect.gen(function* () {
        yield* buildAppUnderTest();

        const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
        const credentialResponse = yield* HttpClient.post("/api/auth/pairing-token", {
          headers: {
            cookie: ownerCookie,
          },
          body: yield* HttpBody.json({}),
        });
        const credential = (yield* credentialResponse.json) as {
          readonly credential: string;
        };
        const tokenUrl = yield* getHttpServerUrl("/oauth/token");
        const publicUrl = new URL(tokenUrl);
        publicUrl.host = "environment.example.test";
        const now = yield* DateTime.now;
        const dpop = makeDpopProof({
          method: "POST",
          url: publicUrl.href,
          iat: Math.floor(now.epochMilliseconds / 1_000),
        });

        const bootstrap = yield* exchangeAccessToken(credential.credential, {
          headers: {
            dpop: dpop.proof,
            "x-forwarded-host": `spoof.example, ${publicUrl.host}`,
          },
          scope: "orchestration:read orchestration:operate terminal:operate review:write",
        });

        assert.equal(bootstrap.response.status, 200);
        assert.equal(bootstrap.body.token_type, "DPoP");
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("rejects token exchange DPoP proofs bound to leftmost spoofed forwarded hosts", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
      const credentialResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: ownerCookie,
        },
        body: yield* HttpBody.json({}),
      });
      const credential = (yield* credentialResponse.json) as {
        readonly credential: string;
      };
      const tokenUrl = yield* getHttpServerUrl("/oauth/token");
      const spoofedUrl = new URL(tokenUrl);
      spoofedUrl.host = "spoof.example";
      const now = yield* DateTime.now;
      const dpop = makeDpopProof({
        method: "POST",
        url: spoofedUrl.href,
        iat: Math.floor(now.epochMilliseconds / 1_000),
      });

      const bootstrap = yield* exchangeAccessToken(credential.credential, {
        headers: {
          dpop: dpop.proof,
          "x-forwarded-host": `${spoofedUrl.host}, environment.example.test`,
        },
        scope: "orchestration:read orchestration:operate terminal:operate review:write",
      });

      assert.equal(bootstrap.response.status, 401);
      assert.equal(bootstrap.body._tag, "EnvironmentAuthInvalidError");
      assert.equal(bootstrap.body.code, "auth_invalid");
      assert.equal(bootstrap.body.reason, "invalid_credential");
      assert.equal(typeof bootstrap.body.traceId, "string");
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("negotiates permessage-deflate with clients that offer it", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const { cookie, url } = parseSessionCookieFromWsUrl(yield* getWsServerUrl("/ws"));
      const openSocket = (perMessageDeflate: boolean) =>
        Effect.acquireRelease(
          Effect.callback<NodeSocket.NodeWS.WebSocket, Error>((resume) => {
            const socket = new NodeSocket.NodeWS.WebSocket(url, {
              perMessageDeflate,
              ...(cookie ? { headers: { cookie } } : {}),
            });
            socket.on("open", () => resume(Effect.succeed(socket)));
            socket.on("error", (error) => resume(Effect.fail(error)));
          }),
          (socket) => Effect.sync(() => socket.close()),
        );

      const compressed = yield* openSocket(true);
      // The ws client records the negotiated extension only when the server's
      // 101 response accepted the offer.
      assert.include(compressed.extensions, "permessage-deflate");

      const plain = yield* openSocket(false);
      assert.notInclude(plain.extensions, "permessage-deflate");
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("issues short-lived websocket tickets for authenticated bearer sessions", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const bearerToken = yield* getAuthenticatedBearerSessionToken();
      const wsTicketUrl = yield* getHttpServerUrl("/api/auth/websocket-ticket");
      const wsTicketResponse = yield* fetchEffect(wsTicketUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bearerToken}`,
        },
      });
      const wsTicketBody = yield* responseJsonEffect<{
        readonly ticket: string;
        readonly expiresAt: string;
      }>(wsTicketResponse);

      assert.equal(wsTicketResponse.status, 200);
      assert.equal(typeof wsTicketBody.ticket, "string");
      assert.isTrue(wsTicketBody.ticket.length > 0);
      assert.equal(typeof wsTicketBody.expiresAt, "string");
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("does not allow management-only access tokens to operate the environment", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const { response: exchangeResponse, body: tokenBody } = yield* exchangeAccessToken(
        defaultDesktopBootstrapToken,
        { scope: "access:write" },
      );
      assert.equal(exchangeResponse.status, 200);
      assert.equal(tokenBody.scope, "access:write");
      assert.isDefined(tokenBody.access_token);

      const overbroadPairingResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          authorization: `Bearer ${tokenBody.access_token ?? ""}`,
        },
        body: yield* HttpBody.json({}),
      });
      const overbroadPairingBody = (yield* overbroadPairingResponse.json) as {
        readonly requiredScope: string;
      };
      const pairingResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          authorization: `Bearer ${tokenBody.access_token ?? ""}`,
        },
        body: yield* HttpBody.json({ scopes: ["access:write"] }),
      });
      const wsTicketResponse = yield* HttpClient.post("/api/auth/websocket-ticket", {
        headers: {
          authorization: `Bearer ${tokenBody.access_token ?? ""}`,
        },
      });
      const wsTicketBody = (yield* wsTicketResponse.json) as { readonly ticket: string };
      assert.equal(overbroadPairingResponse.status, 403);
      assert.equal(overbroadPairingBody.requiredScope, "orchestration:read");
      assert.equal(pairingResponse.status, 200);
      assert.equal(wsTicketResponse.status, 200);
      const wsUrl = `${yield* getWsServerUrl("/ws", { authenticated: false })}?wsTicket=${encodeURIComponent(wsTicketBody.ticket)}`;
      const rpcError = yield* Effect.flip(
        Effect.scoped(withWsRpcClient(wsUrl, (client) => client[WS_METHODS.serverGetConfig]({}))),
      );
      assert.equal(rpcError._tag, "EnvironmentAuthorizationError");
      if (rpcError._tag === "EnvironmentAuthorizationError") {
        assert.equal(rpcError.requiredScope, "orchestration:read");
      }
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("includes CORS headers on remote auth success responses", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const origin = crossOriginClientOrigin;
      const { response: tokenResponse, body: tokenBody } = yield* exchangeAccessToken(
        defaultDesktopBootstrapToken,
        {
          headers: { origin },
        },
      );

      assert.equal(tokenResponse.status, 200);
      assertBrowserApiCorsResponseHeaders(tokenResponse.headers);
      assert.equal(tokenBody.token_type, "Bearer");
      assert.equal(typeof tokenBody.access_token, "string");

      const sessionUrl = yield* getHttpServerUrl("/api/auth/session");
      const sessionResponse = yield* fetchEffect(sessionUrl, {
        headers: {
          authorization: `Bearer ${tokenBody.access_token ?? ""}`,
          origin,
        },
      });
      const sessionBody = yield* responseJsonEffect<{
        readonly authenticated: boolean;
        readonly sessionMethod?: string;
      }>(sessionResponse);

      assert.equal(sessionResponse.status, 200);
      assertBrowserApiCorsResponseHeaders(sessionResponse.headers);
      assert.equal(sessionBody.authenticated, true);
      assert.equal(sessionBody.sessionMethod, "bearer-access-token");

      const wsTicketUrl = yield* getHttpServerUrl("/api/auth/websocket-ticket");
      const wsTicketResponse = yield* fetchEffect(wsTicketUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokenBody.access_token ?? ""}`,
          origin,
        },
      });
      const wsTicketBody = yield* responseJsonEffect<{
        readonly ticket: string;
      }>(wsTicketResponse);

      assert.equal(wsTicketResponse.status, 200);
      assertBrowserApiCorsResponseHeaders(wsTicketResponse.headers);
      assert.equal(typeof wsTicketBody.ticket, "string");
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "responds to remote auth websocket-ticket preflight requests with authorization CORS headers",
    () =>
      Effect.gen(function* () {
        yield* buildAppUnderTest();

        const wsTicketUrl = yield* getHttpServerUrl("/api/auth/websocket-ticket");
        const response = yield* fetchEffect(wsTicketUrl, {
          method: "OPTIONS",
          headers: {
            origin: crossOriginClientOrigin,
            "access-control-request-method": "POST",
            "access-control-request-headers": "authorization",
          },
        });

        assert.equal(response.status, 204);
        assertBrowserApiCorsPreflightHeaders(response.headers);
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("allows configured development origins through ServerConfig", () =>
    Effect.gen(function* () {
      const tailnetOrigin = "https://host.example.ts.net";
      yield* buildAppUnderTest({
        config: {
          devUrl: new URL(crossOriginClientOrigin),
          devAllowedOrigins: [tailnetOrigin],
        },
      });

      const sessionUrl = yield* getHttpServerUrl("/api/auth/session");
      const response = yield* fetchEffect(sessionUrl, {
        method: "OPTIONS",
        headers: {
          origin: tailnetOrigin,
          "access-control-request-method": "GET",
          "access-control-request-headers": "content-type",
        },
      });

      assert.equal(response.status, 204);
      assertBrowserApiCorsPreflightHeaders(response.headers, {
        origin: tailnetOrigin,
        credentials: true,
      });
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  for (const desktopOrigin of ["sollacode://app", "t3code://app", "t3code-dev://app"]) {
    it.effect(`allows credentialed preflights from ${desktopOrigin} in development`, () =>
      Effect.gen(function* () {
        yield* buildAppUnderTest({
          config: { devUrl: new URL(crossOriginClientOrigin) },
        });

        const sessionUrl = yield* getHttpServerUrl("/api/auth/session");
        const response = yield* fetchEffect(sessionUrl, {
          method: "OPTIONS",
          headers: {
            origin: desktopOrigin,
            "access-control-request-method": "GET",
            "access-control-request-headers": "content-type",
          },
        });

        assert.equal(response.status, 204);
        assertBrowserApiCorsPreflightHeaders(response.headers, {
          origin: desktopOrigin,
          credentials: true,
        });
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
    );
  }

  it.effect("includes CORS headers on remote websocket-ticket auth failures", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const wsTicketUrl = yield* getHttpServerUrl("/api/auth/websocket-ticket");
      const response = yield* fetchEffect(wsTicketUrl, {
        method: "POST",
        headers: {
          origin: crossOriginClientOrigin,
        },
      });
      const body = yield* responseJsonEffect<{
        readonly _tag?: string;
        readonly code?: string;
        readonly reason?: string;
        readonly traceId?: string;
      }>(response);

      assert.equal(response.status, 401);
      assertBrowserApiCorsResponseHeaders(response.headers);
      assert.equal(body._tag, "EnvironmentAuthInvalidError");
      assert.equal(body.code, "auth_invalid");
      assert.equal(body.reason, "missing_credential");
      assert.equal(typeof body.traceId, "string");
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("issues authenticated one-time pairing credentials for additional clients", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const response = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: yield* getAuthenticatedSessionCookieHeader(),
        },
        body: yield* HttpBody.json({}),
      });
      const body = (yield* response.json) as {
        readonly credential: string;
        readonly expiresAt: string;
      };

      assert.equal(response.status, 200);
      assert.equal(typeof body.credential, "string");
      assert.isTrue(body.credential.length > 0);
      assert.equal(typeof body.expiresAt, "string");

      const bootstrapResult = yield* bootstrapBrowserSession(body.credential);
      assert.equal(bootstrapResult.response.status, 200);

      const reusedResult = yield* bootstrapBrowserSession(body.credential);
      assert.equal(reusedResult.response.status, 401);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("issues pairing credentials for bearer sessions with access management scope", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const bearerToken = yield* getAuthenticatedBearerSessionToken();
      const response = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          authorization: `Bearer ${bearerToken}`,
        },
        body: yield* HttpBody.json({ label: "Hosted web" }),
      });
      const body = (yield* response.json) as {
        readonly credential: string;
        readonly label?: string;
      };

      assert.equal(response.status, 200);
      assert.isTrue(body.credential.length > 0);
      assert.equal(body.label, "Hosted web");
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("re-reads usage when a connected computer used a usage reset", () =>
    Effect.gen(function* () {
      const notices: Array<{ readonly driver: string; readonly email: string | null }> = [];
      yield* buildAppUnderTest({
        layers: {
          providerRegistry: {
            applyUsageResetNotice: (input) =>
              Effect.sync(() => {
                notices.push(input);
                return [ProviderInstanceId.make("claudeAgent")];
              }),
          },
        },
      });

      const unsigned = yield* HttpClient.post("/api/provider-usage/reset-notice", {
        body: yield* HttpBody.json({ driver: "claudeAgent", email: "work@example.com" }),
      });
      assert.equal(unsigned.status, 401);

      const bearerToken = yield* getAuthenticatedBearerSessionToken();
      const malformed = yield* HttpClient.post("/api/provider-usage/reset-notice", {
        headers: { authorization: `Bearer ${bearerToken}` },
        body: yield* HttpBody.json({ email: "work@example.com" }),
      });
      assert.equal(malformed.status, 400);

      const response = yield* HttpClient.post("/api/provider-usage/reset-notice", {
        headers: { authorization: `Bearer ${bearerToken}` },
        body: yield* HttpBody.json({ driver: "claudeAgent", email: "work@example.com" }),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(yield* response.json, { refreshed: 1 });
      assert.deepEqual(notices, [{ driver: "claudeAgent", email: "work@example.com" }]);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("rejects pairing credentials with an empty scope grant", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const response = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: yield* getAuthenticatedSessionCookieHeader(),
        },
        body: yield* HttpBody.json({ scopes: [] }),
      });
      const body = (yield* response.json) as {
        readonly code: string;
        readonly reason: string;
      };

      assert.equal(response.status, 400);
      assert.equal(body.code, "invalid_request");
      assert.equal(body.reason, "invalid_scope");
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("rejects unauthenticated pairing credential requests", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const response = yield* HttpClient.post("/api/auth/pairing-token", {
        body: yield* HttpBody.json({}),
      });
      assert.equal(response.status, 401);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("lists and revokes pairing links for access management sessions", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        config: {
          host: "0.0.0.0",
        },
      });

      const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
      const createdResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: ownerCookie,
        },
        body: yield* HttpBody.json({}),
      });
      const createdBody = (yield* createdResponse.json) as {
        readonly id: string;
        readonly credential: string;
      };

      const listResponse = yield* HttpClient.get("/api/auth/pairing-links", {
        headers: {
          cookie: ownerCookie,
        },
      });
      const listedLinks = (yield* listResponse.json) as ReadonlyArray<{
        readonly id: string;
        readonly credential: string;
      }>;

      const revokeResponse = yield* HttpClient.post("/api/auth/pairing-links/revoke", {
        headers: {
          cookie: ownerCookie,
          "content-type": "application/json",
        },
        body: HttpBody.text(jsonRequestBody({ id: createdBody.id }), "application/json"),
      });
      const revokedBootstrap = yield* bootstrapBrowserSession(createdBody.credential);

      assert.equal(createdResponse.status, 200);
      assert.equal(listResponse.status, 200);
      assert.isTrue(listedLinks.some((entry) => entry.id === createdBody.id));
      assert.equal(revokeResponse.status, 200);
      assert.equal(revokedBootstrap.response.status, 401);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("rejects pairing credential requests without access management scope", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        config: {
          host: "0.0.0.0",
        },
      });

      const ownerResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: yield* getAuthenticatedSessionCookieHeader(),
        },
        body: yield* HttpBody.json({}),
      });
      const ownerBody = (yield* ownerResponse.json) as {
        readonly credential: string;
      };
      assert.equal(ownerResponse.status, 200);

      const pairedSessionCookie = yield* getAuthenticatedSessionCookieHeader(ownerBody.credential);
      const pairedResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: pairedSessionCookie,
        },
        body: yield* HttpBody.json({}),
      });
      const pairedBody = (yield* pairedResponse.json) as {
        readonly _tag: string;
        readonly code: string;
        readonly requiredScope: string;
        readonly traceId: string;
      };

      assert.equal(pairedResponse.status, 403);
      assert.equal(pairedBody._tag, "EnvironmentScopeRequiredError");
      assert.equal(pairedBody.code, "insufficient_scope");
      assert.equal(pairedBody.requiredScope, "access:write");
      assert.equal(typeof pairedBody.traceId, "string");
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("lists paired clients and revokes other sessions while keeping the administrator", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        config: {
          host: "0.0.0.0",
        },
      });

      const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
      const pairingTokenUrl = yield* getHttpServerUrl("/api/auth/pairing-token");
      const ownerPairingResponse = yield* fetchEffect(pairingTokenUrl, {
        method: "POST",
        headers: {
          cookie: ownerCookie,
          "content-type": "application/json",
        },
        body: jsonRequestBody({
          label: "Julius iPhone",
        }),
      });
      const ownerPairingBody = yield* responseJsonEffect<{
        readonly credential: string;
        readonly label?: string;
      }>(ownerPairingResponse);
      assert.equal(ownerPairingResponse.status, 200);
      const pairedSessionBootstrap = yield* bootstrapBrowserSession(ownerPairingBody.credential, {
        headers: {
          "user-agent":
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1",
        },
      });
      const pairedSessionCookie = pairedSessionBootstrap.cookie?.split(";")[0];
      assert.isDefined(pairedSessionCookie);

      const pairedSessionCookieHeader = pairedSessionCookie ?? "";
      const listBeforeResponse = yield* HttpClient.get("/api/auth/clients", {
        headers: {
          cookie: ownerCookie,
        },
      });
      const clientsBefore = (yield* listBeforeResponse.json) as ReadonlyArray<{
        readonly sessionId: string;
        readonly current: boolean;
        readonly client: {
          readonly label?: string;
          readonly deviceType: string;
          readonly ipAddress?: string;
          readonly os?: string;
          readonly browser?: string;
        };
      }>;
      const pairedClientBefore = clientsBefore.find((entry) => !entry.current);
      const pairedSessionId = clientsBefore.find((entry) => !entry.current)?.sessionId;

      const revokeOthersResponse = yield* HttpClient.post("/api/auth/clients/revoke-others", {
        headers: {
          cookie: ownerCookie,
        },
      });
      const revokeOthersBody = (yield* revokeOthersResponse.json) as {
        readonly revokedCount: number;
      };

      const listAfterResponse = yield* HttpClient.get("/api/auth/clients", {
        headers: {
          cookie: ownerCookie,
        },
      });
      const clientsAfter = (yield* listAfterResponse.json) as ReadonlyArray<{
        readonly sessionId: string;
        readonly current: boolean;
      }>;

      const pairedClientPairingResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: pairedSessionCookieHeader,
        },
        body: yield* HttpBody.json({}),
      });
      const pairedClientPairingBody = (yield* pairedClientPairingResponse.json) as {
        readonly _tag: string;
        readonly code: string;
        readonly reason: string;
        readonly traceId: string;
      };

      assert.equal(listBeforeResponse.status, 200);
      assert.equal(ownerPairingBody.label, "Julius iPhone");
      assert.lengthOf(clientsBefore, 2);
      assert.isDefined(pairedSessionId);
      assert.isDefined(pairedClientBefore);
      assert.deepInclude(pairedClientBefore?.client, {
        label: "Julius iPhone",
        deviceType: "mobile",
        os: "iOS",
        browser: "Safari",
        ipAddress: "127.0.0.1",
      });
      assert.equal(revokeOthersResponse.status, 200);
      assert.equal(revokeOthersBody.revokedCount, 1);
      assert.equal(listAfterResponse.status, 200);
      assert.lengthOf(clientsAfter, 1);
      assert.equal(clientsAfter[0]?.current, true);
      assert.equal(pairedClientPairingResponse.status, 401);
      assert.equal(pairedClientPairingBody._tag, "EnvironmentAuthInvalidError");
      assert.equal(pairedClientPairingBody.code, "auth_invalid");
      assert.equal(pairedClientPairingBody.reason, "invalid_credential");
      assert.equal(typeof pairedClientPairingBody.traceId, "string");
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("separates access inventory reads from credential management writes", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        config: {
          host: "0.0.0.0",
        },
      });

      const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
      const issueScopedSession = Effect.fnUntraced(function* (
        scope: "access:read" | "access:write",
      ) {
        const pairingResponse = yield* HttpClient.post("/api/auth/pairing-token", {
          headers: {
            cookie: ownerCookie,
          },
          body: yield* HttpBody.json({ scopes: [scope] }),
        });
        assert.equal(pairingResponse.status, 200);
        const pairingBody = (yield* pairingResponse.json) as {
          readonly credential: string;
        };
        return yield* getAuthenticatedSessionCookieHeader(pairingBody.credential);
      });

      const readCookie = yield* issueScopedSession("access:read");
      const readListResponse = yield* HttpClient.get("/api/auth/clients", {
        headers: {
          cookie: readCookie,
        },
      });
      const readWriteResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: readCookie,
        },
        body: yield* HttpBody.json({}),
      });
      const readWriteBody = (yield* readWriteResponse.json) as {
        readonly requiredScope: string;
      };

      const writeCookie = yield* issueScopedSession("access:write");
      const writeListResponse = yield* HttpClient.get("/api/auth/clients", {
        headers: {
          cookie: writeCookie,
        },
      });
      const writeListBody = (yield* writeListResponse.json) as {
        readonly requiredScope: string;
      };

      assert.equal(readListResponse.status, 200);
      assert.equal(readWriteResponse.status, 403);
      assert.equal(readWriteBody.requiredScope, "access:write");
      assert.equal(writeListResponse.status, 403);
      assert.equal(writeListBody.requiredScope, "access:read");
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("revokes an individual paired client session", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        config: {
          host: "0.0.0.0",
        },
      });

      const ownerCookie = yield* getAuthenticatedSessionCookieHeader();
      const pairingResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: ownerCookie,
        },
        body: yield* HttpBody.json({}),
      });
      const pairingBody = (yield* pairingResponse.json) as {
        readonly credential: string;
      };
      const pairedSessionCookie = yield* getAuthenticatedSessionCookieHeader(
        pairingBody.credential,
      );

      const clientsResponse = yield* HttpClient.get("/api/auth/clients", {
        headers: {
          cookie: ownerCookie,
        },
      });
      const clients = (yield* clientsResponse.json) as ReadonlyArray<{
        readonly sessionId: string;
        readonly current: boolean;
      }>;
      const pairedSessionId = clients.find((entry) => !entry.current)?.sessionId;
      assert.isDefined(pairedSessionId);

      const socketUrl = yield* getWsServerUrl("/ws", { authenticated: false });
      const connected = yield* Effect.acquireRelease(
        Effect.callback<
          { readonly socket: NodeSocket.NodeWS.WebSocket; readonly closed: Promise<void> },
          Error
        >((resume) => {
          const socket = new NodeSocket.NodeWS.WebSocket(socketUrl, {
            headers: { cookie: pairedSessionCookie },
          });
          const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
          socket.once("open", () => resume(Effect.succeed({ socket, closed })));
          socket.once("error", (error) => resume(Effect.fail(error)));
        }),
        ({ socket }) => Effect.sync(() => socket.close()),
      );

      const revokeResponse = yield* HttpClient.post("/api/auth/clients/revoke", {
        headers: {
          cookie: ownerCookie,
          "content-type": "application/json",
        },
        body: HttpBody.text(jsonRequestBody({ sessionId: pairedSessionId }), "application/json"),
      });
      const pairedClientPairingResponse = yield* HttpClient.post("/api/auth/pairing-token", {
        headers: {
          cookie: pairedSessionCookie,
        },
        body: yield* HttpBody.json({}),
      });

      assert.equal(revokeResponse.status, 200);
      assert.equal(pairedClientPairingResponse.status, 401);
      yield* Effect.promise(() => connected.closed);
      assert.equal(connected.socket.readyState, NodeSocket.NodeWS.WebSocket.CLOSED);
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("allows reusing the desktop bootstrap credential", () =>
    Effect.gen(function* () {
      // The desktop-bootstrap grant is delivered over trusted IPC at
      // backend launch and needs to stay claimable after a renderer
      // refresh, so it's intentionally reusable (unlike user-facing
      // one-time pairing credentials).
      yield* buildAppUnderTest();

      const first = yield* bootstrapBrowserSession();
      const second = yield* bootstrapBrowserSession();

      assert.equal(first.response.status, 200);
      assert.equal(second.response.status, 200);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("keeps one provider sign-in across websocket connections", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("claude_account_2");
      const snapshot = {
        instanceId,
        driver: ProviderDriverKind.make("claudeAgent"),
        displayName: "Claude 2",
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "unauthenticated" },
        checkedAt: "2026-11-10T00:00:00.000Z",
        models: [],
        slashCommands: [],
        skills: [],
      } satisfies ServerProvider;
      let current: ServerProvider = snapshot;
      let liveSignedIn = false;
      const staleCredentialDetected = yield* Deferred.make<void>();
      // Only what the account switch reads; the login command waits until cancelled.
      const instance = {
        instanceId,
        driverKind: snapshot.driver,
        displayName: snapshot.displayName,
        enabled: true,
        snapshot: {
          getSnapshot: Effect.sync(() => current),
        } as unknown as ProviderInstance["snapshot"],
        accountAuth: {
          binaryPath: "/bin/sh",
          environment: {},
          logoutArgs: ["-c", "true"],
          loginArgs: ["-c", "sleep 30"],
          statusArgs: ["-c", "true"],
          parseStatus: () => ({ loggedIn: liveSignedIn, accountLabel: null }),
        },
      } satisfies Partial<ProviderInstance> as unknown as ProviderInstance;
      yield* buildAppUnderTest({
        layers: {
          providerRegistry: {
            refreshInstance: () =>
              Deferred.succeed(staleCredentialDetected, undefined).pipe(Effect.as([current])),
          },
          providerInstanceRegistry: {
            getInstance: (id) => Effect.succeed(id === instanceId ? instance : undefined),
          },
        },
      });

      // A reload opens a new connection; the sign-in it started must still be found.
      const wsUrl = yield* getWsServerUrl("/ws");
      const started = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.serverStartProviderAccountSwitch]({ instanceId, intent: "sign-in" }),
        ),
      );
      const found = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.serverGetProviderAccountSwitch]({ instanceId }),
        ),
      );
      assert.equal(found?.id, started.id);
      assert.equal(found?.intent, "sign-in");
      const legacy = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.serverLegacyStartProviderAccountSwitch]({ instanceId }),
        ),
      );
      assert.equal(legacy.id, started.id);
      assert.equal(legacy.intent, "sign-in");
      const incompatibleIntent = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.serverStartProviderAccountSwitch]({
            instanceId,
            intent: "reauthenticate",
          }).pipe(Effect.flip),
        ),
      );
      assert.include(incompatibleIntent.message, "A different sign-in action is in progress");

      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.serverCancelProviderAccountSwitch]({
            instanceId,
            switchId: started.id,
          }),
        ),
      );
      current = { ...snapshot, auth: { status: "authenticated", email: "fixture@example.com" } };
      const config = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) => client[WS_METHODS.serverGetConfig]({})),
      );
      assert.isTrue(config.providerAccountManagement);
      const oldClient = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client["server.startProviderAccountSwitch"]({ instanceId }).pipe(Effect.flip),
        ),
      );
      assert.include(oldClient.message, "Update your Solla Code client");
      const afterLegacy = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.serverGetProviderAccountSwitch]({ instanceId }),
        ),
      );
      assert.isNull(afterLegacy);
      current = snapshot;
      liveSignedIn = true;
      const liveLegacy = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client["server.startProviderAccountSwitch"]({ instanceId }),
        ),
      );
      yield* Deferred.await(staleCredentialDetected);
      const refused = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.serverGetProviderAccountSwitch]({
            instanceId,
            switchId: liveLegacy.id,
          }),
        ),
      );
      assert.equal(refused?.status, "failed");
      assert.include(refused?.message ?? "", "Update your Solla Code client");
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("rejects a stale legacy provider map without removing a newly created account", () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService.pipe(
        Effect.provide(ServerSettings.layerTest()),
      );
      yield* buildAppUnderTest({ layers: { serverSettings: settings } });
      const wsUrl = yield* getWsServerUrl("/ws");
      const original = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) => client[WS_METHODS.serverGetSettings]({})),
      );
      const created = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) => client[WS_METHODS.serverCreateClaudeAccount]({})),
      );
      const rejected = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.serverUpdateSettings]({
            patch: {
              providerInstances: original.providerInstances,
              startChatsInAgentMode: !original.startChatsInAgentMode,
            },
          }).pipe(Effect.flip),
        ),
      );
      assert.include(rejected.message, "Update your Solla Code client");
      assert.notInclude(rejected.message, "settings.json");
      assert.notMatch(rejected.message, /\/.*settings/);
      const next = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) => client[WS_METHODS.serverGetSettings]({})),
      );
      assert.isDefined(next.providerInstances[created.instanceId]);
      assert.equal(next.startChatsInAgentMode, original.startChatsInAgentMode);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "returns EnvironmentAuthorizationError before legacy providerInstances rejection when terminal:operate is missing",
    () =>
      Effect.gen(function* () {
        yield* buildAppUnderTest();
        const { body: tokenBody } = yield* exchangeAccessToken(defaultDesktopBootstrapToken, {
          scope: "orchestration:read orchestration:operate",
        });
        const wsTicketResponse = yield* HttpClient.post("/api/auth/websocket-ticket", {
          headers: { authorization: `Bearer ${tokenBody.access_token ?? ""}` },
        });
        const wsTicketBody = (yield* wsTicketResponse.json) as { readonly ticket: string };
        const wsUrl = `${yield* getWsServerUrl("/ws", { authenticated: false })}?wsTicket=${encodeURIComponent(wsTicketBody.ticket)}`;

        const legacyError = yield* Effect.flip(
          Effect.scoped(
            withWsRpcClient(wsUrl, (client) =>
              client[WS_METHODS.serverUpdateSettings]({
                patch: { providerInstances: {} },
              }),
            ),
          ),
        );
        assert.equal(legacyError._tag, "EnvironmentAuthorizationError");
        if (legacyError._tag === "EnvironmentAuthorizationError") {
          assert.equal(legacyError.requiredScope, "terminal:operate");
        }

        const createError = yield* Effect.flip(
          Effect.scoped(
            withWsRpcClient(wsUrl, (client) => client[WS_METHODS.serverCreateClaudeAccount]({})),
          ),
        );
        assert.equal(createError._tag, "EnvironmentAuthorizationError");
        if (createError._tag === "EnvironmentAuthorizationError") {
          assert.equal(createError.requiredScope, "terminal:operate");
        }
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "checks a backup worktrees folder when it is saved and hides it from other clients",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "ws-backup-worktrees-" }),
        );
        const settings = yield* ServerSettings.ServerSettingsService.pipe(
          Effect.provide(ServerSettings.layerTest()),
        );
        yield* buildAppUnderTest({ layers: { serverSettings: settings } });
        const ownerUrl = yield* getWsServerUrl("/ws");
        const save = (url: string, patch: ServerSettingsPatch) =>
          Effect.scoped(
            withWsRpcClient(url, (client) => client[WS_METHODS.serverUpdateSettings]({ patch })),
          );
        const readState = (url: string) =>
          Effect.scoped(
            withWsRpcClient(url, (client) => client[WS_METHODS.serverGetBackupWorktreesStatus]({})),
          );
        assert.deepEqual(yield* readState(ownerUrl), { state: "notSet" });

        const file = path.join(root, "notes.txt");
        yield* fs.writeFileString(file, "keep");
        for (const [folder, reason] of [
          ["trees", "full path"],
          [file, "Choose a folder"],
        ] as const) {
          const refused = yield* save(ownerUrl, { backupWorktreesDir: folder }).pipe(Effect.flip);
          assert.equal(refused._tag, "ServerSettingsError");
          if (refused._tag === "ServerSettingsError") assert.include(refused.detail ?? "", reason);
        }
        assert.equal((yield* settings.getSettings).backupWorktreesDir, "");

        const folder = path.join(root, "drive", "trees");
        const saved = yield* save(ownerUrl, {
          backupWorktreesDir: folder,
          backupWorktreesBelowGb: 80,
        });
        assert.equal(saved.backupWorktreesDir, folder);
        assert.equal(saved.backupWorktreesBelowGb, 80);
        assert.equal((yield* readState(ownerUrl)).state, "ready");

        // Its drive is unplugged: the state says so, and other settings still save.
        yield* fs.rename(path.join(root, "drive"), path.join(root, "unplugged"));
        assert.deepEqual(yield* readState(ownerUrl), { state: "missing" });
        yield* save(ownerUrl, { backupWorktreesDir: folder, backupWorktreesEnabled: false });
        assert.isFalse(yield* fs.exists(folder));

        const { body: tokenBody } = yield* exchangeAccessToken(defaultDesktopBootstrapToken, {
          scope: "orchestration:read orchestration:operate",
        });
        const viewerUrl = Effect.gen(function* () {
          const response = yield* HttpClient.post("/api/auth/websocket-ticket", {
            headers: { authorization: `Bearer ${tokenBody.access_token ?? ""}` },
          });
          const { ticket } = (yield* response.json) as { readonly ticket: string };
          const url = yield* getWsServerUrl("/ws", { authenticated: false });
          return `${url}?wsTicket=${encodeURIComponent(ticket)}`;
        });
        const seen = yield* Effect.scoped(
          withWsRpcClient(yield* viewerUrl, (client) => client[WS_METHODS.serverGetSettings]({})),
        );
        assert.equal(seen.backupWorktreesDir, "");
        const seenConfig = yield* Effect.scoped(
          withWsRpcClient(yield* viewerUrl, (client) => client[WS_METHODS.serverGetConfig]({})),
        );
        assert.equal(seenConfig.settings.backupWorktreesDir, "");
        assert.deepEqual(yield* readState(yield* viewerUrl), { state: "noAccess" });
        for (const patch of [
          { backupWorktreesDir: path.join(root, "theirs") },
          { backupWorktreesEnabled: true },
          { backupWorktreesBelowGb: 10 },
        ]) {
          const refused = yield* save(yield* viewerUrl, patch).pipe(Effect.flip);
          assert.equal(refused._tag, "EnvironmentAuthorizationError");
          assert.notInclude(refused.message, root);
        }
        assert.isFalse(yield* fs.exists(path.join(root, "theirs")));
        const kept = yield* settings.getSettings;
        assert.equal(kept.backupWorktreesDir, folder);
        assert.isFalse(kept.backupWorktreesEnabled);
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "inspects and imports native global standing rules read-only over WS RPC and restricts non-terminal viewers",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homeDir = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "ws-global-standing-rules-" }),
        );
        yield* fs.makeDirectory(path.join(homeDir, ".codex"), { recursive: true });
        yield* fs.writeFileString(
          path.join(homeDir, ".codex", "AGENTS.md"),
          "Use targeted verification.",
        );
        const settings = yield* ServerSettings.ServerSettingsService.pipe(
          Effect.provide(ServerSettings.layerTest()),
        );
        const rulesService = yield* GlobalStandingRules.pipe(
          Effect.provide(GlobalStandingRules.layer({ homeDir })),
        );
        yield* buildAppUnderTest({
          layers: { serverSettings: settings, globalStandingRules: rulesService },
        });
        const ownerUrl = yield* getWsServerUrl("/ws");

        const status = yield* Effect.scoped(
          withWsRpcClient(ownerUrl, (client) =>
            client[WS_METHODS.serverGetGlobalStandingRulesStatus]({}),
          ),
        );
        assert.equal(status.state, "ready");
        if (status.state === "ready") {
          assert.equal(status.hasDrift, true);
          assert.equal(status.activeFallbackSource, "codex");
          assert.equal(status.files.find((f) => f.source === "codex")?.state, "present");
          assert.equal(status.files.find((f) => f.source === "antigravity")?.state, "missing");
        }

        const imported = yield* Effect.scoped(
          withWsRpcClient(ownerUrl, (client) =>
            client[WS_METHODS.serverImportGlobalStandingRules]({ source: "codex" }),
          ),
        );
        assert.equal(imported.source, "codex");
        assert.equal(imported.content, "Use targeted verification.");
        assert.equal(imported.truncated, false);

        const saved = yield* Effect.scoped(
          withWsRpcClient(ownerUrl, (client) =>
            client[WS_METHODS.serverUpdateSettings]({
              patch: { globalStandingRules: imported.content },
            }),
          ),
        );
        assert.equal(saved.globalStandingRules, "Use targeted verification.");

        // Restricted viewer without terminal:operate gets noAccess, redacted settings, and auth error on import/edit.
        const { body: tokenBody } = yield* exchangeAccessToken(defaultDesktopBootstrapToken, {
          scope: "orchestration:read orchestration:operate",
        });
        const makeViewerUrl = Effect.gen(function* () {
          const response = yield* HttpClient.post("/api/auth/websocket-ticket", {
            headers: { authorization: `Bearer ${tokenBody.access_token ?? ""}` },
          });
          const { ticket } = (yield* response.json) as { readonly ticket: string };
          const url = yield* getWsServerUrl("/ws", { authenticated: false });
          return `${url}?wsTicket=${encodeURIComponent(ticket)}`;
        });

        const viewerStatus = yield* Effect.scoped(
          withWsRpcClient(yield* makeViewerUrl, (client) =>
            client[WS_METHODS.serverGetGlobalStandingRulesStatus]({}),
          ),
        );
        assert.deepEqual(viewerStatus, { state: "noAccess" });

        const viewerSettings = yield* Effect.scoped(
          withWsRpcClient(yield* makeViewerUrl, (client) =>
            client[WS_METHODS.serverGetSettings]({}),
          ),
        );
        assert.equal(viewerSettings.globalStandingRules, "");

        const importDenied = yield* Effect.scoped(
          withWsRpcClient(yield* makeViewerUrl, (client) =>
            client[WS_METHODS.serverImportGlobalStandingRules]({ source: "codex" }),
          ),
        ).pipe(Effect.flip);
        assert.equal(importDenied._tag, "EnvironmentAuthorizationError");

        const saveDenied = yield* Effect.scoped(
          withWsRpcClient(yield* makeViewerUrl, (client) =>
            client[WS_METHODS.serverUpdateSettings]({
              patch: { globalStandingRules: "Injected by viewer" },
            }),
          ),
        ).pipe(Effect.flip);
        assert.equal(saveDenied._tag, "EnvironmentAuthorizationError");
        assert.equal(
          (yield* settings.getSettings).globalStandingRules,
          "Use targeted verification.",
        );
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  const makeVibeContext = (
    projectId: ProjectId,
    workspaceRoot: string,
    createdAt: string,
    onCommand?: (command: OrchestrationCommand) => void,
    streamDomainEvents: Stream.Stream<OrchestrationEvent> = Stream.empty,
    realGit = false,
  ) => {
    const host = Layer.mergeAll(
      Layer.mock(ProjectionSnapshotQuery.ProjectionSnapshotQuery)({
        getThreadShellById: (id) =>
          Effect.succeed(Option.some(makeDefaultOrchestrationThreadShell({ id, projectId }))),
        getProjectShellById: (id) =>
          Effect.succeed(
            id === projectId
              ? Option.some({
                  id: projectId,
                  title: "Release test",
                  workspaceRoot,
                  defaultModelSelection,
                  scripts: [],
                  createdAt,
                  updatedAt: createdAt,
                })
              : Option.none(),
          ),
      }),
      realGit
        ? GitVcsDriver.layer.pipe(
            Layer.provide(
              ServerConfig.ServerConfig.layerTest(workspaceRoot, { prefix: "vibe-open-" }),
            ),
          )
        : Layer.mock(GitVcsDriver.GitVcsDriver)({
            execute: () =>
              Effect.succeed({
                exitCode: ChildProcessSpawner.ExitCode(1),
                stdout: "",
                stderr: "No git repository",
                stdoutTruncated: false,
                stderrTruncated: false,
              }),
          }),
      Layer.mock(OrchestrationEngine.OrchestrationEngineService)({
        streamDomainEvents,
        dispatch: (command) =>
          Effect.sync(() => {
            onCommand?.(command);
            return { sequence: 0 };
          }),
      }),
      VibeStoreLive.pipe(Layer.provideMerge(SqlitePersistenceMemory)),
    );
    return Layer.build(
      VibeSchedulerLive.pipe(Layer.provideMerge(VibeBoardsLive), Layer.provideMerge(host)),
    );
  };

  it.effect(
    "opens a Vibe board with Git only for operators and refreshes a read-only viewer",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "vibe-open-board-" });
        const projectId = defaultProjectId;
        const context = yield* makeVibeContext(
          projectId,
          root,
          "2026-01-01T00:00:00.000Z",
          undefined,
          Stream.empty,
          true,
        );
        const boards = Context.get(context, VibeBoards);
        yield* buildAppUnderTest({ vibeBoards: boards });
        const operator = yield* getWsServerUrl("/ws");
        const { body } = yield* exchangeAccessToken(defaultDesktopBootstrapToken, {
          scope: "orchestration:read",
        });
        assert.equal(body.scope, "orchestration:read");
        const ticket = yield* HttpClient.post("/api/auth/websocket-ticket", {
          headers: { authorization: `Bearer ${body.access_token}` },
        });
        const token = (yield* ticket.json) as { readonly ticket: string };
        const reader =
          (yield* getWsServerUrl("/ws", { authenticated: false })) +
          "?wsTicket=" +
          encodeURIComponent(token.ticket);
        yield* Effect.scoped(
          withWsRpcClient(reader, (viewer) =>
            Effect.gen(function* () {
              const updates = yield* watchVibeBoard(viewer, projectId).pipe(
                Stream.toQueue({ capacity: 4 }),
              );
              assert.isFalse((yield* Queue.take(updates)).usesWorktrees);
              assert.isFalse(yield* fs.exists(path.join(root, ".git")));
              const opened = Option.getOrThrow(
                yield* withWsRpcClient(operator, (client) =>
                  Stream.runHead(watchVibeBoard(client, projectId)),
                ),
              );
              assert.isTrue(opened.usesWorktrees);
              assert.isOk(opened.baseBranch);
              assert.isTrue(yield* fs.exists(path.join(root, ".git", "HEAD")));
              const refreshed = yield* Queue.take(updates);
              assert.isTrue(refreshed.usesWorktrees);
              assert.equal(refreshed.baseBranch, opened.baseBranch);
            }),
          ),
        );
      }).pipe(Effect.provide(NodeHttpServer.layerTest), TestClock.withLive),
    15000,
  );

  it.effect(
    "streams only the owning Vibe item's posted images and restores them on reconnect",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "vibe-images-" });
        const at = "2026-01-01T00:00:00.000Z";
        const events = yield* PubSub.unbounded<OrchestrationEvent>();
        const context = yield* makeVibeContext(
          defaultProjectId,
          root,
          at,
          undefined,
          Stream.fromPubSub(events),
        );
        const boards = Context.get(context, VibeBoards);
        const messages = yield* ProjectionThreadMessageRepository.pipe(
          Effect.provide(ProjectionThreadMessageRepositoryLive),
          Effect.provide(context),
        );
        const seed = Effect.fn("seedImages")(function* (title: string) {
          const { itemId } = yield* boards.createItem({
            projectId: defaultProjectId,
            title,
            description: "",
          });
          const item = Option.getOrThrow(yield* boards.store.getItem(itemId));
          const threadId = ThreadId.make(`vibe-item:${itemId}:12345678`);
          yield* boards.store.saveItem({ ...item, status: "working", workerThreadId: threadId });
          return { itemId, threadId };
        });
        const a = yield* seed("First");
        const b = yield* seed("Second");
        const sql = Context.get(context, SqlClient.SqlClient);
        const post = Effect.fn("postImage")(function* (
          threadId: ThreadId,
          key: string,
          id: string,
        ) {
          const payload = {
            threadId,
            messageId: MessageId.make("agent-image:" + key),
            role: "assistant",
            text: "",
            turnId: null,
            attachments: [
              { type: "image", id, name: "Progress.png", mimeType: "image/png", sizeBytes: 42 },
            ],
            streaming: false,
            createdAt: at,
            updatedAt: at,
          } as const;
          yield* messages.upsert({ ...payload, isStreaming: false });
          yield* PubSub.publish(events, {
            sequence: 1,
            eventId: EventId.make(key),
            aggregateKind: "thread",
            aggregateId: threadId,
            occurredAt: at,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "thread.message-sent",
            payload,
          });
        });
        const emitGeneratedActivity = Effect.fn("emitGeneratedActivity")(function* (
          threadId: ThreadId,
          key: string,
          attachmentId: string,
        ) {
          const activityPayload = {
            itemType: "image_view",
            title: "Image view",
            data: {
              item: {
                type: "imageGeneration",
                savedPath: "/Users/me/.codex/generated_images/generated-shot.png",
              },
              result: {
                content: [{ type: "image", mimeType: "image/png", attachmentId }],
              },
            },
          };
          const activityPayloadJson = yield* encodeUnknownJson(activityPayload);
          yield* sql`INSERT INTO projection_thread_activities
            (activity_id, thread_id, tone, kind, summary, payload_json, sequence, created_at)
            VALUES (${key}, ${threadId}, 'tool', 'tool.completed', 'Image view', ${activityPayloadJson}, 2, '2026-01-01T00:00:01.000Z')`;
          yield* PubSub.publish(events, {
            sequence: 2,
            eventId: EventId.make("act-" + key),
            aggregateKind: "thread",
            aggregateId: threadId,
            occurredAt: "2026-01-01T00:00:01.000Z",
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "thread.activity-appended",
            payload: {
              threadId,
              activity: {
                id: EventId.make(key),
                tone: "tool",
                kind: "tool.completed",
                summary: "Image view",
                payload: activityPayload,
                turnId: null,
                createdAt: "2026-01-01T00:00:01.000Z",
              },
            },
          });
        });
        yield* buildAppUnderTest({ vibeBoards: boards });
        const url = yield* getWsServerUrl("/ws");
        const first = createAttachmentId(a.threadId)!;
        const generated = createAttachmentId(a.threadId)!;
        const second = createAttachmentId(b.threadId)!;
        yield* Effect.scoped(
          withWsRpcClient(url, (client) =>
            Effect.gen(function* () {
              const watch = (itemId: typeof a.itemId) =>
                client[WS_METHODS.vibeItemImagesSubscribe]({ itemId }).pipe(
                  Stream.toQueue({ capacity: 4 }),
                );
              const left = yield* watch(a.itemId);
              const right = yield* watch(b.itemId);
              assert.deepEqual((yield* Queue.take(left)).images, []);
              assert.deepEqual((yield* Queue.take(right)).images, []);
              yield* post(a.threadId, "first", first);
              const preview = (yield* Queue.take(left)).images;
              assert.deepEqual(preview, [
                {
                  threadId: a.threadId,
                  attachmentId: first,
                  source: "display_image",
                  title: "Progress.png",
                  createdAt: at,
                },
              ]);
              // Live tool.completed generated image streams immediately to the open item.
              yield* emitGeneratedActivity(a.threadId, "gen-a", generated);
              const withGenerated = (yield* Queue.take(left)).images;
              assert.deepEqual(
                withGenerated.map((image) => ({
                  attachmentId: image.attachmentId,
                  title: image.title,
                  source: image.source,
                })),
                [
                  { attachmentId: generated, title: "generated-shot.png", source: undefined },
                  { attachmentId: first, title: "Progress.png", source: "display_image" },
                ],
              );
              // Displaying that same generated image deduplicates by attachmentId instead of adding a third entry.
              yield* post(a.threadId, "gen-shown", generated);
              const deduped = (yield* Queue.take(left)).images;
              assert.deepEqual(
                deduped.map((image) => image.attachmentId),
                [generated, first],
              );
              assert.equal(deduped[0]?.source, "display_image");
              // User attachments on the item remain completely unaffected.
              const detailAfter = yield* client[WS_METHODS.vibeItemDetail]({ itemId: a.itemId });
              assert.deepEqual(detailAfter.item.attachments, []);
              yield* post(b.threadId, "second", second);
              assert.deepEqual(
                (yield* Queue.take(right)).images.map((image) => image.attachmentId),
                [second],
              );
            }).pipe(Effect.scoped),
          ),
        );
        yield* Effect.scoped(
          withWsRpcClient(url, (client) =>
            Effect.gen(function* () {
              const input = { itemId: a.itemId };
              const restored = Option.getOrThrow(
                yield* Stream.runHead(client[WS_METHODS.vibeItemImagesSubscribe](input)),
              );
              assert.deepEqual(
                restored.images.map((image) => image.attachmentId),
                [generated, first],
              );
              assert.deepEqual(restored, yield* client[WS_METHODS.vibeItemImages](input));
            }),
          ),
        );
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("reconnects Vibe board, detail and warnings after offline builder recovery", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "vibe-reconnect-" }),
      );
      const at = "2026-01-01T00:00:00.000Z";
      const projectId = defaultProjectId;
      const starts: OrchestrationCommand[] = [];
      const context = yield* makeVibeContext(projectId, root, at, (command) => {
        if (command.type === "thread.turn.start") starts.push(command);
      });
      const boards = Context.get(context, VibeBoards);
      const sql = Context.get(context, SqlClient.SqlClient);
      const seed = Effect.fn("seedWarning")(function* (title: string) {
        const { itemId } = yield* boards.createItem({ projectId, title, description: "" });
        const item = Option.getOrThrow(yield* boards.store.getItem(itemId));
        const threadId = ThreadId.make(`vibe-item:${itemId}:worker`);
        const messageId = MessageId.make(`vibe:${itemId}:1`);
        yield* boards.store.saveItem({
          ...item,
          status: "needs-you",
          workerThreadId: threadId,
          promptSeq: 1,
          promptMessageId: messageId,
          promptDispatchedAt: at,
          promptText: title,
          attention: { kind: "dispatch-failed", message: "Startup failed.", at },
        });
        yield* sql`INSERT INTO thread_work_obligations
          (obligation_id, thread_id, source_turn_id, kind, state, provider_instance_id, created_at, updated_at)
          VALUES (${itemId}, ${threadId}, ${`turn-start:${messageId}`}, 'active-turn-recovery', 'cancelled', 'codex', ${at}, ${at})`;
        return { itemId, threadId, messageId };
      });
      const late = yield* seed("Late success");
      const failed = yield* seed("Still cancelled");
      yield* buildAppUnderTest({ vibeBoards: boards });
      const url = yield* getWsServerUrl("/ws");
      // Each scope owns its socket and subscriptions. No connection is open during recovery.
      const connect = () =>
        Effect.scoped(
          withWsRpcClient(url, (client) =>
            Effect.gen(function* () {
              const snapshot = Option.getOrThrow(
                yield* Stream.runHead(watchVibeBoard(client, projectId)),
              );
              const { overview } = Option.getOrThrow(
                yield* Stream.runHead(client[WS_METHODS.vibeOverviewSubscribe]({})),
              );
              const warnings =
                overview.boards.find((board) => board.projectId === projectId)?.attentionItems ??
                [];
              const details = yield* Effect.forEach([late, failed], ({ itemId }) =>
                client[WS_METHODS.vibeItemDetail]({ itemId }),
              );
              return details.map(({ item }) => {
                const card = snapshot.items.find((entry) => entry.itemId === item.itemId);
                assert.equal(card?.status, item.status);
                assert.deepEqual(card?.attention, item.attention);
                const warning = warnings.find((entry) => entry.itemId === item.itemId);
                assert.equal(warning?.kind, item.attention?.kind);
                assert.equal(warning?.message, item.attention?.message);
                assert.equal(warning?.at, item.attention?.at);
                return [item.status, item.attention?.kind ?? null] as const;
              });
            }),
          ),
        );
      let cached = yield* connect();
      const terminal = ["needs-you", "dispatch-failed"] as const;
      assert.deepEqual(cached, [terminal, terminal]);
      yield* sql`INSERT INTO projection_turns
        (thread_id, turn_id, pending_message_id, state, requested_at, checkpoint_files_json)
        VALUES (${late.threadId}, 'late-turn', ${late.messageId}, 'completed', ${at}, '[]')`;
      yield* Context.get(context, VibeScheduler).drain;
      assert.deepEqual(cached, [terminal, terminal]);
      cached = yield* connect();
      assert.deepEqual(cached, [["working", null], terminal]);
      assert.lengthOf(starts, 0);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "streams acknowledgment, retry and replacement of an older deploy failure to two WebSocket clients",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "release-history-" }),
        );
        const projectId = ProjectId.make("project-release-history");
        const releaseId = VibeReleaseId.make("legacy-failed-release");
        const createdAt = "2026-01-01T00:00:00.000Z";
        const context = yield* makeVibeContext(projectId, workspaceRoot, createdAt);
        const boards = Context.get(context, VibeBoards);
        yield* boards.updateBoard({ projectId, deployPrompt: "Verify the shipped release." });
        const release = makeInitialReleaseRecord({
          projectId,
          releaseId,
          releaseVersion: null,
          baseBranch: "main",
          status: "shipped",
          autoApproved: false,
          itemIds: [],
          itemTitles: [],
          landedCommits: [],
          createdAt,
          shippedAt: createdAt,
        });
        yield* boards.store.insertRelease({
          ...release,
          deployStatus: "failed",
          deployError: "Timed out",
        });
        for (let index = 0; index < 20; index += 1) {
          // Identical timestamps also exercise the tie breaker in the history cursor.
          yield* boards.store.insertRelease({
            ...release,
            releaseId: VibeReleaseId.make(`newer-${index}`),
            createdAt: "2026-02-01T00:00:00.000Z",
          });
        }

        yield* buildAppUnderTest({ vibeBoards: boards });
        const wsUrl = yield* getWsServerUrl("/ws");
        yield* withWsRpcClient(wsUrl, (first) =>
          withWsRpcClient(wsUrl, (second) =>
            Effect.gen(function* () {
              const history = (
                input: Parameters<(typeof first)[typeof WS_METHODS.vibeReleaseHistorySubscribe]>[0],
              ) =>
                first[WS_METHODS.vibeReleaseHistorySubscribe](input).pipe(
                  Stream.runHead,
                  Effect.map(Option.getOrThrow),
                );
              const initialHistory = yield* history({ projectId });
              assert.equal(initialHistory.releases.length, 20);
              assert.ok(initialHistory.next);
              const olderHistory = yield* first[WS_METHODS.vibeReleaseHistorySubscribe]({
                projectId,
                before: initialHistory.next,
              }).pipe(Stream.toQueue({ capacity: 4 }));
              const failures = yield* second[WS_METHODS.vibeReleaseHistorySubscribe]({
                projectId,
                failuresOnly: true,
              }).pipe(Stream.toQueue({ capacity: 4 }));
              assert.deepEqual(
                (yield* Queue.take(olderHistory)).releases.map((entry) => entry.releaseId),
                [releaseId],
              );
              assert.deepEqual(
                (yield* Queue.take(failures)).releases.map((entry) => entry.releaseId),
                [releaseId],
              );

              const subscribe = (client: WsRpcClient) =>
                watchVibeBoard(client, projectId).pipe(Stream.toQueue({ capacity: 4 }));
              const boardUpdates = yield* Effect.all([subscribe(first), subscribe(second)]);
              for (const updates of boardUpdates) {
                const snapshot = yield* Queue.take(updates);
                assert.equal(snapshot.failedDeployCount, 1);
                assert.equal(snapshot.activeDeployCount, 0);
                assert.isFalse(
                  snapshot.recentReleases.some((entry) => entry.releaseId === releaseId),
                );
              }
              const attempt = {
                projectId,
                releaseId,
                deployCompletedAt: null,
                deployThreadId: null,
              };
              const mismatch = yield* Effect.flip(
                first[WS_METHODS.vibeReleaseAcknowledgeDeployFailure]({
                  ...attempt,
                  projectId: ProjectId.make("another-project"),
                }),
              );
              assert.equal(mismatch._tag, "VibeNotFoundError");

              const result = yield* first[WS_METHODS.vibeReleaseAcknowledgeDeployFailure](attempt);
              assert.ok(result.deployFailureAcknowledgedAt);
              for (const updates of boardUpdates) {
                assert.equal((yield* Queue.take(updates)).failedDeployCount, 0);
              }
              assert.deepEqual((yield* Queue.take(failures)).releases, []);
              const preserved = (yield* Queue.take(olderHistory)).releases[0];
              assert.equal(preserved?.deployError, "Timed out");
              assert.equal(
                preserved?.deployFailureAcknowledgedAt,
                result.deployFailureAcknowledgedAt,
              );

              const queued = yield* first[WS_METHODS.vibeReleaseDeploy]({ releaseId });
              assert.equal(queued.deployStatus, "queued");
              assert.isDefined(queued.latestArchivedDeployAttemptId);
              for (const updates of boardUpdates) {
                const snapshot = yield* Queue.take(updates);
                assert.equal(snapshot.failedDeployCount, 0);
                assert.equal(snapshot.activeDeployCount, 1);
                assert.isTrue(
                  snapshot.recentReleases.some((entry) => entry.releaseId === releaseId),
                );
              }
              assert.deepEqual((yield* Queue.take(failures)).releases, []);
              const retry = (yield* Queue.take(olderHistory)).releases[0];
              assert.equal(retry?.deployStatus, "queued");
              assert.equal(
                retry?.latestArchivedDeployAttemptId,
                queued.latestArchivedDeployAttemptId,
              );
              const archived = yield* second[WS_METHODS.vibeReleaseDeployAttempts]({
                projectId,
                releaseId,
              });
              assert.equal(archived.attempts[0]?.attemptId, queued.latestArchivedDeployAttemptId);
              assert.equal(archived.attempts[0]?.deployError, "Timed out");
              assert.equal(
                archived.attempts[0]?.deployFailureAcknowledgedAt,
                result.deployFailureAcknowledgedAt,
              );

              // The retry fails off page one. Queueing another release should update both
              // subscribers and a fresh history read without acknowledging the retry.
              const observed = Option.getOrThrow(yield* boards.store.getRelease(releaseId));
              yield* boards.failDeploy(observed, "Retry failed");
              for (const updates of boardUpdates) {
                assert.equal((yield* Queue.take(updates)).failedDeployCount, 1);
              }
              assert.equal((yield* Queue.take(failures)).releases[0]?.releaseId, releaseId);
              assert.equal(
                (yield* Queue.take(olderHistory)).releases[0]?.deployError,
                "Retry failed",
              );
              yield* second[WS_METHODS.vibeReleaseDeploy]({
                releaseId: VibeReleaseId.make("newer-1"),
              });
              for (const updates of boardUpdates) {
                assert.equal((yield* Queue.take(updates)).failedDeployCount, 0);
              }
              assert.deepEqual((yield* Queue.take(failures)).releases, []);
              assert.deepEqual((yield* history({ projectId, failuresOnly: true })).releases, []);
              const refreshed = (yield* history({ projectId, before: initialHistory.next }))
                .releases[0];
              assert.isTrue(refreshed?.deployFailureSuperseded);
              assert.isNull(refreshed?.deployFailureAcknowledgedAt);
              assert.equal(refreshed?.deployError, "Retry failed");
            }),
          ),
        );
      }).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
      ),
  );

  it.effect("accepts websocket rpc handshake with a bootstrapped browser session cookie", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const { response: bootstrapResponse, cookie } = yield* bootstrapBrowserSession();

      assert.equal(bootstrapResponse.status, 200);
      assert.isDefined(cookie);

      const wsUrl = appendSessionCookieToWsUrl(
        yield* getWsServerUrl("/ws", { authenticated: false }),
        cookie?.split(";")[0] ?? "",
      );
      const response = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) => client[WS_METHODS.serverGetConfig]({})),
      );

      assert.equal(response.environment.environmentId, testEnvironmentDescriptor.environmentId);
      assert.equal(response.auth.policy, "desktop-managed-local");
      assert.equal(response.shellResumeCompletionMarker, true);
      assert.equal(response.threadResumeCompletionMarker, true);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("does not block server config when editor discovery never resolves", () =>
    Effect.gen(function* () {
      const discoveryInterrupted = yield* Deferred.make<void>();
      const responseFiber = yield* resolveAvailableEditorsForConfig(
        Effect.never.pipe(
          Effect.onInterrupt(() => Deferred.succeed(discoveryInterrupted, undefined)),
        ),
      ).pipe(Effect.forkChild);

      yield* TestClock.adjust(Duration.seconds(5));

      const availableEditors = yield* Fiber.join(responseFiber);
      yield* Deferred.await(discoveryInterrupted);
      assert.deepEqual(availableEditors, []);
    }),
  );

  it.effect(
    "rejects websocket rpc handshake when a session token is only provided via query string",
    () =>
      Effect.gen(function* () {
        yield* buildAppUnderTest();

        const { cookie } = yield* bootstrapBrowserSession();
        assert.isDefined(cookie);
        const sessionToken = extractSessionTokenFromSetCookie(cookie ?? "");
        const wsUrl = `${yield* getWsServerUrl("/ws", { authenticated: false })}?token=${encodeURIComponent(sessionToken)}`;

        const error = yield* Effect.flip(
          Effect.scoped(withWsRpcClient(wsUrl, (client) => client[WS_METHODS.serverGetConfig]({}))),
        );

        assert.equal(error._tag, "RpcClientError");
        assertInclude(String(error), "SocketOpenError");
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "accepts websocket rpc handshake with a dedicated websocket ticket in the query string",
    () =>
      Effect.gen(function* () {
        yield* buildAppUnderTest();

        const bearerToken = yield* getAuthenticatedBearerSessionToken();
        const wsTicketUrl = yield* getHttpServerUrl("/api/auth/websocket-ticket");
        const wsTicketResponse = yield* fetchEffect(wsTicketUrl, {
          method: "POST",
          headers: {
            authorization: `Bearer ${bearerToken}`,
          },
        });
        const wsTicketBody = yield* responseJsonEffect<{
          readonly ticket: string;
        }>(wsTicketResponse);
        const wsUrl = `${yield* getWsServerUrl("/ws", { authenticated: false })}?wsTicket=${encodeURIComponent(wsTicketBody.ticket)}`;

        const response = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) => client[WS_METHODS.serverGetConfig]({})),
        );

        assert.equal(response.environment.environmentId, testEnvironmentDescriptor.environmentId);
        assert.equal(response.auth.policy, "desktop-managed-local");
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("proxies browser OTLP trace exports through the server", () =>
    Effect.gen(function* () {
      const upstreamRequests: Array<{
        readonly body: string;
        readonly contentType: string | null;
      }> = [];
      const localTraceRecords: Array<unknown> = [];
      const payload = {
        resourceSpans: [
          {
            resource: {
              attributes: [
                {
                  key: "service.name",
                  value: { stringValue: "t3-web" },
                },
              ],
            },
            scopeSpans: [
              {
                scope: {
                  name: "effect",
                  version: "4.0.0-beta.43",
                },
                spans: [
                  {
                    traceId: "11111111111111111111111111111111",
                    spanId: "2222222222222222",
                    parentSpanId: "3333333333333333",
                    name: "RpcClient.server.getSettings",
                    kind: 3,
                    startTimeUnixNano: "1000000",
                    endTimeUnixNano: "2000000",
                    attributes: [
                      {
                        key: "rpc.method",
                        value: { stringValue: "server.getSettings" },
                      },
                    ],
                    events: [
                      {
                        name: "http.request",
                        timeUnixNano: "1500000",
                        attributes: [
                          {
                            key: "http.status_code",
                            value: { intValue: "200" },
                          },
                        ],
                      },
                    ],
                    links: [],
                    status: {
                      code: "STATUS_CODE_OK",
                    },
                    flags: 1,
                  },
                ],
              },
            ],
          },
        ],
      };

      const collector = yield* Effect.acquireRelease(
        Effect.promise(async () => {
          const NodeHttp = await import("node:http");

          return await new Promise<{
            readonly close: () => Promise<void>;
            readonly url: string;
          }>((resolve, reject) => {
            const server = NodeHttp.createServer((request, response) => {
              const chunks: Buffer[] = [];
              request.on("data", (chunk) => {
                chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
              });
              request.on("end", () => {
                upstreamRequests.push({
                  body: Buffer.concat(chunks).toString("utf8"),
                  contentType: request.headers["content-type"] ?? null,
                });
                response.statusCode = 204;
                response.end();
              });
            });

            server.on("error", reject);
            server.listen(0, "127.0.0.1", () => {
              const address = server.address();
              if (!address || typeof address === "string") {
                reject(new Error("Expected TCP collector address"));
                return;
              }

              resolve({
                url: `http://127.0.0.1:${address.port}/v1/traces`,
                close: () =>
                  new Promise<void>((resolveClose, rejectClose) => {
                    server.close((error) => {
                      if (error) {
                        rejectClose(error);
                        return;
                      }
                      resolveClose();
                    });
                  }),
              });
            });
          });
        }),
        ({ close }) => Effect.promise(close),
      );

      yield* buildAppUnderTest({
        config: {
          otlpTracesUrl: collector.url,
        },
        layers: {
          browserTraceCollector: {
            record: (records) =>
              Effect.sync(() => {
                localTraceRecords.push(...records);
              }),
          },
        },
      });

      const response = yield* HttpClient.post("/api/observability/v1/traces", {
        headers: {
          cookie: yield* getAuthenticatedSessionCookieHeader(),
          "content-type": "application/json",
          origin: new URL(yield* getHttpServerUrl()).origin,
        },
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        body: HttpBody.text(JSON.stringify(payload), "application/json"),
      });

      assert.equal(response.status, 204);
      assert.equal(response.headers["access-control-allow-origin"], "*");
      assert.deepEqual(localTraceRecords, [
        {
          type: "otlp-span",
          name: "RpcClient.server.getSettings",
          traceId: "11111111111111111111111111111111",
          spanId: "2222222222222222",
          parentSpanId: "3333333333333333",
          sampled: true,
          kind: "client",
          startTimeUnixNano: "1000000",
          endTimeUnixNano: "2000000",
          durationMs: 1,
          attributes: {
            "rpc.method": "server.getSettings",
          },
          resourceAttributes: {
            "service.name": "t3-web",
          },
          scope: {
            name: "effect",
            version: "4.0.0-beta.43",
            attributes: {},
          },
          events: [
            {
              name: "http.request",
              timeUnixNano: "1500000",
              attributes: {
                "http.status_code": "200",
              },
            },
          ],
          links: [],
          status: {
            code: "STATUS_CODE_OK",
          },
        },
      ]);
      assert.deepEqual(upstreamRequests, [
        {
          body: jsonRequestBody(payload),
          contentType: "application/json",
        },
      ]);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("responds to browser OTLP trace preflight requests with CORS headers", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const response = yield* HttpClient.options("/api/observability/v1/traces", {
        headers: {
          origin: "http://localhost:5733",
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type",
        },
      });

      assert.equal(response.status, 204);
      assertBrowserApiCorsPreflightHeaders(response.headers);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "stores browser OTLP trace exports locally when no upstream collector is configured",
    () =>
      Effect.gen(function* () {
        const localTraceRecords: Array<unknown> = [];
        const payload = yield* makeBrowserOtlpPayload("client.test");
        const resourceSpan = payload.resourceSpans[0];
        const scopeSpan = resourceSpan?.scopeSpans[0];
        const span = scopeSpan?.spans[0];

        assert.notEqual(resourceSpan, undefined);
        assert.notEqual(scopeSpan, undefined);
        assert.notEqual(span, undefined);
        if (!resourceSpan || !scopeSpan || !span) {
          return;
        }

        yield* buildAppUnderTest({
          layers: {
            browserTraceCollector: {
              record: (records) =>
                Effect.sync(() => {
                  localTraceRecords.push(...records);
                }),
            },
          },
        });

        const response = yield* HttpClient.post("/api/observability/v1/traces", {
          headers: {
            cookie: yield* getAuthenticatedSessionCookieHeader(),
            "content-type": "application/json",
          },
          // @effect-diagnostics-next-line preferSchemaOverJson:off
          body: HttpBody.text(JSON.stringify(payload), "application/json"),
        });

        assert.equal(response.status, 204);
        assert.equal(localTraceRecords.length, 1);
        const record = localTraceRecords[0] as {
          readonly type: string;
          readonly name: string;
          readonly traceId: string;
          readonly spanId: string;
          readonly kind: string;
          readonly attributes: Readonly<Record<string, unknown>>;
          readonly events: ReadonlyArray<unknown>;
          readonly links: ReadonlyArray<unknown>;
          readonly scope: {
            readonly name?: string;
            readonly attributes: Readonly<Record<string, unknown>>;
          };
          readonly resourceAttributes: Readonly<Record<string, unknown>>;
          readonly status?: {
            readonly code?: string;
          };
        };

        assert.equal(record.type, "otlp-span");
        assert.equal(record.name, span.name);
        assert.equal(record.traceId, span.traceId);
        assert.equal(record.spanId, span.spanId);
        assert.equal(record.kind, "internal");
        assert.deepEqual(record.attributes, {});
        assert.deepEqual(record.events, []);
        assert.deepEqual(record.links, []);
        assert.equal(record.scope.name, scopeSpan.scope.name);
        assert.deepEqual(record.scope.attributes, {});
        assert.equal(record.resourceAttributes["service.name"], "t3-web");
        assert.equal(record.status?.code, String(span.status.code));
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("routes websocket rpc server.upsertKeybinding", () =>
    Effect.gen(function* () {
      const rule: KeybindingRule = {
        command: "terminal.toggle",
        key: "ctrl+k",
      };
      const resolved: ResolvedKeybindingRule = {
        command: "terminal.toggle",
        shortcut: {
          key: "k",
          metaKey: false,
          ctrlKey: true,
          shiftKey: false,
          altKey: false,
          modKey: true,
        },
      };

      yield* buildAppUnderTest({
        layers: {
          keybindings: {
            upsertKeybindingRule: () => Effect.succeed([resolved]),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const response = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) => client[WS_METHODS.serverUpsertKeybinding](rule)),
      );

      assert.deepEqual(response.issues, []);
      assert.deepEqual(response.keybindings, [resolved]);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("routes websocket rpc server.removeKeybinding", () =>
    Effect.gen(function* () {
      const rule: KeybindingRule = {
        command: "terminal.toggle",
        key: "ctrl+k",
      };
      const resolved: ResolvedKeybindingRule = {
        command: "terminal.toggle",
        shortcut: {
          key: "j",
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          modKey: true,
        },
      };

      yield* buildAppUnderTest({
        layers: {
          keybindings: {
            removeKeybindingRule: () => Effect.succeed([resolved]),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const response = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) => client[WS_METHODS.serverRemoveKeybinding](rule)),
      );

      assert.deepEqual(response.issues, []);
      assert.deepEqual(response.keybindings, [resolved]);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("shares one preview automation broker across websocket sessions", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* buildAppUnderTest();

        const wsUrl = yield* getWsServerUrl("/ws");
        const firstConnected = yield* Deferred.make<string>();
        const firstClosed = yield* Deferred.make<void>();
        const host = {
          clientId: "shared-preview-host",
          environmentId: testEnvironmentDescriptor.environmentId,
        } as const;

        yield* withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.previewAutomationConnect](host).pipe(
            Stream.tap((event) =>
              event.type === "connected"
                ? Deferred.succeed(firstConnected, event.connectionId)
                : Effect.void,
            ),
            Stream.runDrain,
            Effect.ensuring(Deferred.succeed(firstClosed, undefined)),
          ),
        ).pipe(Effect.forkScoped);

        const firstConnectionId = yield* Deferred.await(firstConnected);
        const replacementEvent = yield* withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.previewAutomationConnect](host).pipe(Stream.runHead),
        ).pipe(Effect.map(Option.getOrThrow));
        const firstStreamClosed = yield* Deferred.await(firstClosed).pipe(
          Effect.timeoutOption("2 seconds"),
        );

        assert.equal(replacementEvent.type, "connected");
        assert.notEqual(replacementEvent.connectionId, firstConnectionId);
        assert.isTrue(Option.isSome(firstStreamClosed));
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("relays saved-password changes only to the desktop app on this machine", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* buildAppUnderTest();

        const summary = {
          id: "credential-1",
          label: "Work GitHub",
          origin: "https://github.com",
          createdAt: "2026-09-23T00:00:00.000Z",
          updatedAt: "2026-09-23T00:00:00.000Z",
        };
        const host = (clientId: string) =>
          ({
            clientId,
            environmentId: testEnvironmentDescriptor.environmentId,
            environmentLocal: true,
            manageCredentials: true,
          }) as const;
        const serveVault = (wsUrl: string, clientId: string, connected: Deferred.Deferred<void>) =>
          withWsRpcClient(wsUrl, (client) =>
            client[WS_METHODS.previewAutomationConnect](host(clientId)).pipe(
              Stream.runForEach((event) => {
                if (event.type === "connected") return Deferred.succeed(connected, undefined);
                if (event.type !== "credentialVault") return Effect.void;
                return client[WS_METHODS.previewAutomationRespond]({
                  clientId,
                  connectionId: event.connectionId,
                  requestId: event.request.requestId,
                  ok: true,
                  result: [summary],
                });
              }),
            ),
          ).pipe(Effect.forkScoped);
        const cookieWsUrl = yield* getWsServerUrl("/ws");
        const listFromRemote = withWsRpcClient(cookieWsUrl, (client) =>
          client[WS_METHODS.previewCredentialsList]({}),
        );

        // A browser session claiming the role is ignored: it would otherwise
        // be handed every new password typed into another device's settings.
        const browserConnected = yield* Deferred.make<void>();
        yield* serveVault(cookieWsUrl, "browser-claiming-vault", browserConnected);
        yield* Deferred.await(browserConnected);
        const unavailable = yield* Effect.flip(listFromRemote);
        assert.equal(unavailable._tag, "PreviewCredentialVaultError");
        if (unavailable._tag === "PreviewCredentialVaultError") {
          assert.equal(unavailable.reason, "desktopUnavailable");
        }

        const bearerToken = yield* getAuthenticatedBearerSessionToken();
        const wsTicketResponse = yield* HttpClient.post("/api/auth/websocket-ticket", {
          headers: { authorization: `Bearer ${bearerToken}` },
        });
        const wsTicketBody = (yield* wsTicketResponse.json) as { readonly ticket: string };
        const desktopWsUrl = `${yield* getWsServerUrl("/ws", { authenticated: false })}?wsTicket=${encodeURIComponent(wsTicketBody.ticket)}`;
        const desktopConnected = yield* Deferred.make<void>();
        yield* serveVault(desktopWsUrl, "local-desktop", desktopConnected);
        yield* Deferred.await(desktopConnected);

        assert.deepEqual(yield* listFromRemote, [summary]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("rejects websocket rpc handshake when session authentication is missing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-auth-required-" });
      yield* fs.writeFileString(
        path.join(workspaceDir, "needle-file.ts"),
        "export const needle = 1;",
      );

      yield* buildAppUnderTest();

      const wsUrl = yield* getWsServerUrl("/ws", { authenticated: false });
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.projectsSearchEntries]({
            cwd: workspaceDir,
            query: "needle",
            limit: 10,
          }),
        ).pipe(Effect.result),
      );

      assertTrue(result._tag === "Failure");
      const failureMessage = String(result.failure);
      assertTrue(
        failureMessage.includes("SocketOpenError") || failureMessage.includes("SocketCloseError"),
      );
      assertTrue(
        failureMessage.includes("Unauthorized") ||
          failureMessage.includes("An error occurred during Open"),
      );
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("routes websocket rpc subscribeServerConfig streams snapshot then update", () =>
    Effect.gen(function* () {
      const providers = [
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready" as const,
          auth: { status: "authenticated" as const },
          checkedAt: "2026-04-11T00:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
        },
      ] as const;
      const changeEvent = {
        keybindings: [],
        issues: [],
      } as const;

      yield* buildAppUnderTest({
        config: {
          otlpTracesUrl: "http://localhost:4318/v1/traces",
          otlpMetricsUrl: "http://localhost:4318/v1/metrics",
        },
        layers: {
          keybindings: {
            loadConfigState: Effect.succeed({
              keybindings: [],
              issues: [],
            }),
            streamChanges: Stream.succeed(changeEvent),
            subscribeChanges: Effect.succeed(Stream.succeed(changeEvent)),
          },
          providerRegistry: {
            getProviders: Effect.succeed(providers),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const events = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.subscribeServerConfig]({}).pipe(Stream.take(2), Stream.runCollect),
        ),
      );

      const [first, second] = Array.from(events);
      assert.equal(first?.type, "snapshot");
      if (first?.type === "snapshot") {
        assert.equal(first.version, 1);
        assert.deepEqual(first.config.keybindings, []);
        assert.deepEqual(first.config.issues, []);
        assert.deepEqual(first.config.providers, providers);
        assert.equal(first.config.observability.logsDirectoryPath.endsWith("/logs"), true);
        assert.equal(first.config.observability.localTracingEnabled, true);
        assert.equal(first.config.observability.otlpTracesUrl, "http://localhost:4318/v1/traces");
        assert.equal(first.config.observability.otlpTracesEnabled, true);
        assert.equal(first.config.observability.otlpMetricsUrl, "http://localhost:4318/v1/metrics");
        assert.equal(first.config.observability.otlpMetricsEnabled, true);
        assert.deepEqual(first.config.settings, DEFAULT_SERVER_SETTINGS);
      }
      assert.deepEqual(second, {
        version: 1,
        type: "keybindingsUpdated",
        payload: { keybindings: [], issues: [] },
      });
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("streams editor discovery after the config snapshot", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        layers: {
          externalLauncher: {
            resolveAvailableEditors: () => Effect.succeed([EditorId.make("vscode")]),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const events = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.subscribeServerConfig]({}).pipe(Stream.take(2), Stream.runCollect),
        ),
      );

      const [snapshot, update] = Array.from(events);
      assert.equal(snapshot?.type, "snapshot");
      if (snapshot?.type === "snapshot") {
        assert.deepEqual(snapshot.config.availableEditors, []);
      }
      assert.deepEqual(update, {
        version: 1,
        type: "editorsUpdated",
        payload: { availableEditors: ["vscode"] },
      });
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("does not lose a settings update while creating the config snapshot", () =>
    Effect.gen(function* () {
      const settingsChanges = yield* PubSub.unbounded<typeof DEFAULT_SERVER_SETTINGS>();
      const updatedSettings: typeof DEFAULT_SERVER_SETTINGS = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          ...DEFAULT_SERVER_SETTINGS.providerInstances,
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: false,
            config: DEFAULT_SERVER_SETTINGS.providers.claudeAgent,
          },
        },
      };

      yield* buildAppUnderTest({
        layers: {
          keybindings: {
            loadConfigState: Effect.succeed({
              keybindings: [],
              issues: [],
            }),
            streamChanges: Stream.empty,
          },
          providerRegistry: {
            getProviders: Effect.succeed([]),
            streamChanges: Stream.empty,
          },
          serverSettings: {
            getSettings: PubSub.publish(settingsChanges, updatedSettings).pipe(
              Effect.as(DEFAULT_SERVER_SETTINGS),
            ),
            streamChanges: Stream.fromPubSub(settingsChanges),
            subscribeChanges: PubSub.subscribe(settingsChanges).pipe(
              Effect.map(Stream.fromSubscription),
            ),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const events = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.subscribeServerConfig]({}).pipe(Stream.take(2), Stream.runCollect),
        ),
      );

      const [snapshot, update] = Array.from(events);
      assert.equal(snapshot?.type, "snapshot");
      assert.deepEqual(update, {
        version: 1,
        type: "settingsUpdated",
        payload: { settings: updatedSettings },
      });
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("routes websocket resource telemetry through the subscription", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest();

      const wsUrl = yield* getWsServerUrl("/ws");
      const snapshot = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.subscribeResourceTelemetry]({}).pipe(Stream.runHead),
        ),
      );

      assertTrue(Option.isSome(snapshot));
      assert.equal(snapshot.value.processes.length, 0);
      assert.equal(snapshot.value.groups.backend.processCount, 0);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("routes websocket rpc subscribeServerConfig emits provider status updates", () =>
    Effect.gen(function* () {
      const nextProviders = [
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready" as const,
          auth: { status: "authenticated" as const },
          checkedAt: "2026-04-11T00:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
        },
      ] as const;

      yield* buildAppUnderTest({
        layers: {
          keybindings: {
            loadConfigState: Effect.succeed({
              keybindings: [],
              issues: [],
            }),
            streamChanges: Stream.empty,
          },
          providerRegistry: {
            getProviders: Effect.succeed([]),
            streamChanges: Stream.succeed(nextProviders),
            subscribeChanges: Effect.succeed(Stream.succeed(nextProviders)),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const events = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.subscribeServerConfig]({}).pipe(Stream.take(2), Stream.runCollect),
        ),
      );

      const [first, second] = Array.from(events);
      assert.equal(first?.type, "snapshot");
      if (first?.type === "snapshot") {
        assert.deepEqual(first.config.providers, []);
      }
      assert.deepEqual(second, {
        version: 1,
        type: "providerStatuses",
        payload: { providers: nextProviders },
      });
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  const patchTestProvider = (checkedAt: string, extra: Record<string, unknown> = {}) => ({
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready" as const,
    auth: { status: "authenticated" as const },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    ...extra,
  });

  it.effect(
    "routes websocket rpc subscribeServerConfig sends a usage-only provider change as a patch to a client that asked for patches",
    () =>
      Effect.gen(function* () {
        const before = patchTestProvider("2026-04-11T00:00:00.000Z");
        const after = patchTestProvider("2026-04-11T00:05:00.000Z", {
          accountUsageReportedAt: "2026-04-11T00:05:00.000Z",
        });

        yield* buildAppUnderTest({
          layers: {
            keybindings: {
              loadConfigState: Effect.succeed({ keybindings: [], issues: [] }),
              streamChanges: Stream.empty,
            },
            providerRegistry: {
              getProviders: Effect.succeed([before]),
              streamChanges: Stream.succeed([after]),
              subscribeChanges: Effect.succeed(Stream.succeed([after])),
            },
          },
        });

        const wsUrl = yield* getWsServerUrl("/ws");
        const events = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[WS_METHODS.subscribeServerConfig]({ acceptsProviderPatches: true }).pipe(
              Stream.take(2),
              Stream.runCollect,
            ),
          ),
        );

        const [first, second] = Array.from(events);
        assert.equal(first?.type, "snapshot");
        assert.deepEqual(second, {
          version: 1,
          type: "providerStatusesPatch",
          payload: {
            order: [after.instanceId],
            upserted: [],
            volatile: [
              {
                instanceId: after.instanceId,
                checkedAt: after.checkedAt,
                accountUsageReportedAt: "2026-04-11T00:05:00.000Z",
              },
            ],
          },
        });
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "routes websocket rpc subscribeServerConfig keeps sending the full provider list to a client that did not ask for patches",
    () =>
      Effect.gen(function* () {
        const before = patchTestProvider("2026-04-11T00:00:00.000Z");
        const after = patchTestProvider("2026-04-11T00:05:00.000Z");

        yield* buildAppUnderTest({
          layers: {
            keybindings: {
              loadConfigState: Effect.succeed({ keybindings: [], issues: [] }),
              streamChanges: Stream.empty,
            },
            providerRegistry: {
              getProviders: Effect.succeed([before]),
              streamChanges: Stream.succeed([after]),
              subscribeChanges: Effect.succeed(Stream.succeed([after])),
            },
          },
        });

        const wsUrl = yield* getWsServerUrl("/ws");
        const events = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[WS_METHODS.subscribeServerConfig]({}).pipe(Stream.take(2), Stream.runCollect),
          ),
        );

        const [, second] = Array.from(events);
        assert.deepEqual(second, {
          version: 1,
          type: "providerStatuses",
          payload: { providers: [after] },
        });
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("subscribes to provider refreshes before creating the config snapshot", () =>
    Effect.gen(function* () {
      const nextProviders = [
        {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          version: "2.1.221",
          status: "ready" as const,
          auth: { status: "authenticated" as const },
          checkedAt: "2026-08-04T03:49:10.303Z",
          models: [],
          slashCommands: [],
          skills: [],
        },
      ] as const;
      let subscribedBeforeSnapshot = false;

      yield* buildAppUnderTest({
        layers: {
          keybindings: {
            loadConfigState: Effect.succeed({
              keybindings: [],
              issues: [],
            }),
            streamChanges: Stream.empty,
          },
          providerRegistry: {
            getProviders: Effect.sync(() => {
              assertTrue(subscribedBeforeSnapshot);
              return [];
            }),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.sync(() => {
              subscribedBeforeSnapshot = true;
              return Stream.succeed(nextProviders);
            }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const events = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.subscribeServerConfig]({}).pipe(Stream.take(2), Stream.runCollect),
        ),
      );

      const [snapshot, update] = Array.from(events);
      assert.equal(snapshot?.type, "snapshot");
      if (snapshot?.type === "snapshot") {
        assert.deepEqual(snapshot.config.providers, []);
      }
      assert.deepEqual(update, {
        version: 1,
        type: "providerStatuses",
        payload: { providers: nextProviders },
      });
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "routes websocket rpc subscribeServerLifecycle replays snapshot and streams updates",
    () =>
      Effect.gen(function* () {
        const lifecycleEvents = [
          {
            version: 1 as const,
            sequence: 1,
            type: "welcome" as const,
            payload: {
              environment: testEnvironmentDescriptor,
              cwd: "/tmp/project",
              projectName: "project",
            },
          },
        ] as const;
        const readyEvent = {
          version: 1 as const,
          sequence: 2,
          type: "ready" as const,
          payload: { at: "2026-01-01T00:00:00.000Z", environment: testEnvironmentDescriptor },
        };
        const lifecyclePubSub = yield* PubSub.unbounded<
          (typeof lifecycleEvents)[number] | typeof readyEvent
        >();
        const liveEvents = Stream.make(readyEvent);

        yield* buildAppUnderTest({
          layers: {
            serverLifecycleEvents: {
              subscribe: PubSub.subscribe(lifecyclePubSub),
              snapshot: PubSub.publish(lifecyclePubSub, readyEvent).pipe(
                Effect.as({
                  sequence: 1,
                  events: lifecycleEvents,
                }),
              ),
              stream: liveEvents,
            },
          },
        });

        const wsUrl = yield* getWsServerUrl("/ws");
        const events = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[WS_METHODS.subscribeServerLifecycle]({}).pipe(Stream.take(2), Stream.runCollect),
          ),
        );

        const [first, second] = Array.from(events);
        assert.equal(first?.type, "welcome");
        assert.equal(first?.sequence, 1);
        assert.equal(second?.type, "ready");
        assert.equal(second?.sequence, 2);
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("routes websocket rpc projects.searchEntries", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-project-search-" });
      yield* fs.writeFileString(
        path.join(workspaceDir, "needle-file.ts"),
        "export const needle = 1;",
      );

      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: registeredWorkspaceProjectionLayer(workspaceDir),
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const response = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.projectsSearchEntries]({
            cwd: workspaceDir,
            query: "needle",
            limit: 10,
          }),
        ),
      );

      assert.isAtLeast(response.entries.length, 1);
      assert.isTrue(response.entries.some((entry) => entry.path === "needle-file.ts"));
      assert.equal(response.truncated, false);
    }).pipe(Effect.provide(NodeHttpServer.layerTest), TestClock.withLive),
  );

  it.effect("routes websocket rpc projects.listEntries and projects.readFile", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-project-files-" });
      yield* fs.makeDirectory(path.join(workspaceDir, "src"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workspaceDir, "src", "index.ts"),
        "export const answer = 42;\n",
      );

      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: registeredWorkspaceProjectionLayer(workspaceDir),
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const response = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          Effect.all({
            listing: client[WS_METHODS.projectsListEntries]({ cwd: workspaceDir }),
            file: client[WS_METHODS.projectsReadFile]({
              cwd: workspaceDir,
              relativePath: "src/index.ts",
            }),
          }),
        ),
      );

      assert.isTrue(response.listing.entries.some((entry) => entry.path === "src/index.ts"));
      const { mtimeMs, ...file } = response.file;
      assert.isTrue(typeof mtimeMs === "number" && Number.isFinite(mtimeMs));
      assert.deepEqual(file, {
        relativePath: "src/index.ts",
        contents: "export const answer = 42;\n",
        byteLength: 26,
        truncated: false,
      });
    }).pipe(Effect.provide(NodeHttpServer.layerTest), TestClock.withLive),
  );

  it.effect("routes websocket rpc projects.searchEntries excludes gitignored files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceDir = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-ws-project-search-gitignored-",
      });
      yield* fs.writeFileString(path.join(workspaceDir, ".gitignore"), ".venv/\n");
      yield* fs.makeDirectory(path.join(workspaceDir, ".venv", "lib"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workspaceDir, ".venv", "lib", "ignored-search-target.ts"),
        "export const ignored = true;",
      );
      yield* fs.makeDirectory(path.join(workspaceDir, "src"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workspaceDir, "src", "tracked.ts"),
        "export const ok = 1;",
      );

      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: registeredWorkspaceProjectionLayer(workspaceDir),
          vcsDriver: {
            isInsideWorkTree: () => Effect.succeed(true),
            listWorkspaceFiles: () =>
              Effect.succeed({
                paths: ["src/tracked.ts"],
                truncated: false,
                freshness: {
                  source: "live-local",
                  observedAt: TEST_EPOCH,
                  expiresAt: Option.none(),
                },
              }),
            filterIgnoredPaths: (_cwd, relativePaths) =>
              Effect.succeed(
                relativePaths.filter((relativePath) => !relativePath.startsWith(".venv/")),
              ),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const response = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.projectsSearchEntries]({
            cwd: workspaceDir,
            query: "ignored-search-target",
            limit: 10,
          }),
        ),
      );

      assert.equal(response.entries.length, 0);
      assert.equal(response.truncated, false);
    }).pipe(Effect.provide(NodeHttpServer.layerTest), TestClock.withLive),
  );

  it.effect("preserves structured workspace rpc failures", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceDir = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-ws-workspace-errors-",
      });
      const outsideDir = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-ws-workspace-errors-outside-",
      });
      const outsideFile = path.join(outsideDir, "outside.txt");
      yield* fs.writeFileString(outsideFile, "outside\n");
      yield* fs.symlink(outsideFile, path.join(workspaceDir, "linked-outside.txt"));
      const resolvedOutsideFile = yield* fs.realPath(outsideFile);

      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: registeredWorkspaceProjectionLayer(workspaceDir),
        },
      });

      const invalidWorkspace = path.join(workspaceDir, "missing-workspace");
      const missingBrowseParent = path.join(workspaceDir, "missing-browse");
      const sensitiveQuery = "authorization: Bearer secret-token";
      const wsUrl = yield* getWsServerUrl("/ws");
      const results = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          Effect.all({
            search: client[WS_METHODS.projectsSearchEntries]({
              cwd: invalidWorkspace,
              query: sensitiveQuery,
              limit: 10,
            }).pipe(Effect.result),
            list: client[WS_METHODS.projectsListEntries]({ cwd: invalidWorkspace }).pipe(
              Effect.result,
            ),
            read: client[WS_METHODS.projectsReadFile]({
              cwd: workspaceDir,
              relativePath: "linked-outside.txt",
            }).pipe(Effect.result),
            browse: client[WS_METHODS.filesystemBrowse]({
              cwd: workspaceDir,
              partialPath: "./missing-browse/child",
            }).pipe(Effect.result),
          }),
        ),
      );

      if (
        results.search._tag !== "Failure" ||
        results.search.failure._tag !== "ProjectSearchEntriesError"
      ) {
        assert.fail("Expected a ProjectSearchEntriesError");
      }
      const searchError = results.search.failure;
      assert.equal(
        searchError.message,
        `Failed to search workspace entries in '${invalidWorkspace}'.`,
      );
      assert.equal(searchError.cwd, invalidWorkspace);
      assert.equal(searchError.queryLength, sensitiveQuery.length);
      assert.notProperty(searchError, "query");
      assert.notInclude(searchError.message, "Bearer");
      assert.notInclude(searchError.message, "secret-token");
      assert.equal(searchError.limit, 10);
      assert.equal(searchError.failure, "workspace_root_not_found");
      assert.equal(searchError.normalizedCwd, invalidWorkspace);
      assert.isDefined(searchError.cause);

      if (
        results.list._tag !== "Failure" ||
        results.list.failure._tag !== "ProjectListEntriesError"
      ) {
        assert.fail("Expected a ProjectListEntriesError");
      }
      const listError = results.list.failure;
      assert.equal(listError.message, `Failed to list workspace entries in '${invalidWorkspace}'.`);
      assert.equal(listError.cwd, invalidWorkspace);
      assert.equal(listError.failure, "workspace_root_not_found");
      assert.equal(listError.normalizedCwd, invalidWorkspace);
      assert.isDefined(listError.cause);

      if (results.read._tag !== "Failure" || results.read.failure._tag !== "ProjectReadFileError") {
        assert.fail("Expected a ProjectReadFileError");
      }
      const readError = results.read.failure;
      assert.equal(
        readError.message,
        `Failed to read workspace file 'linked-outside.txt' in '${workspaceDir}'.`,
      );
      assert.equal(readError.cwd, workspaceDir);
      assert.equal(readError.relativePath, "linked-outside.txt");
      assert.equal(readError.failure, "resolved_path_outside_root");
      assert.equal(readError.resolvedPath, resolvedOutsideFile);
      assert.isDefined(readError.cause);

      if (
        results.browse._tag !== "Failure" ||
        results.browse.failure._tag !== "FilesystemBrowseError"
      ) {
        assert.fail("Expected a FilesystemBrowseError");
      }
      const browseError = results.browse.failure;
      assert.equal(
        browseError.message,
        `Failed to browse filesystem path './missing-browse/child' from '${workspaceDir}'.`,
      );
      assert.equal(browseError.cwd, workspaceDir);
      assert.equal(browseError.partialPath, "./missing-browse/child");
      assert.equal(browseError.failure, "read_directory_failed");
      assert.equal(browseError.parentPath, missingBrowseParent);
      assert.isDefined(browseError.cause);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("reports workspace root stat failures without relabeling them as missing", () =>
    Effect.gen(function* () {
      if ((yield* HostProcessPlatform) === "win32") return;

      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const blockedRoot = yield* fs.makeTempDirectoryScoped({
        prefix: "t3-ws-workspace-stat-error-",
      });
      const workspaceRoot = path.join(blockedRoot, "workspace");
      yield* fs.makeDirectory(workspaceRoot);
      yield* fs.chmod(blockedRoot, 0o000);

      const result = yield* Effect.gen(function* () {
        yield* buildAppUnderTest({
          layers: {
            projectionSnapshotQuery: registeredWorkspaceProjectionLayer(workspaceRoot),
          },
        });
        const wsUrl = yield* getWsServerUrl("/ws");
        return yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[WS_METHODS.projectsListEntries]({ cwd: workspaceRoot }).pipe(Effect.result),
          ),
        );
      }).pipe(Effect.ensuring(fs.chmod(blockedRoot, 0o700).pipe(Effect.ignore)));

      if (result._tag !== "Failure" || result.failure._tag !== "ProjectListEntriesError") {
        assert.fail("Expected a ProjectListEntriesError");
      }
      const error = result.failure;
      assert.equal(error.failure, "workspace_root_stat_failed");
      assert.equal(error.normalizedCwd, workspaceRoot);
      assert.equal(error.detail, "validate-existing");
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("routes websocket rpc projects.writeFile", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-project-write-" });

      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: registeredWorkspaceProjectionLayer(workspaceDir),
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const response = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.projectsWriteFile]({
            cwd: workspaceDir,
            relativePath: "nested/created.txt",
            contents: "written-by-rpc",
          }),
        ),
      );

      assert.equal(response.relativePath, "nested/created.txt");
      const persisted = yield* fs.readFileString(path.join(workspaceDir, "nested", "created.txt"));
      assert.equal(persisted, "written-by-rpc");
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  const folderProject = {
    ...makeDefaultOrchestrationReadModel().projects[0]!,
    workspaceRoot: "/Users/me/code/acme",
  };
  const folderRemovalHarness = (removable: boolean) => {
    const steps: Array<string> = [];
    return {
      steps,
      layers: {
        projectionSnapshotQuery: {
          getShellSnapshot: () =>
            Effect.succeed({
              snapshotSequence: 1,
              projects: [folderProject],
              threads: [],
              updatedAt: "2026-11-05T00:00:00.000Z",
            }),
        },
        orchestrationEngine: {
          dispatch: (command: OrchestrationCommand) =>
            Effect.sync(() => {
              steps.push(command.type);
              return { sequence: steps.length };
            }),
        },
        projectFolderRemoval: {
          check: () =>
            Effect.succeed({
              workspaceRoot: folderProject.workspaceRoot,
              removable,
              reason: removable ? null : "This is your home folder, or a folder that contains it.",
              trashName: "Trash",
            }),
          moveToTrash: (folder: string) =>
            Effect.sync(() => {
              steps.push(`trash:${folder}`);
              return { folder: "trashed" as const, detail: null, trashName: "Trash" };
            }),
        },
      },
    };
  };

  it.effect("removes the project first, then hands its own folder to the Trash", () =>
    Effect.gen(function* () {
      const { layers, steps } = folderRemovalHarness(true);
      yield* buildAppUnderTest({ layers });
      const wsUrl = yield* getWsServerUrl("/ws");
      const response = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.projectsRemoveWithFolder]({ projectId: folderProject.id }),
        ),
      );
      assert.equal(response.folder, "trashed");
      assert.deepEqual(steps, ["project.delete", "trash:/Users/me/code/acme"]);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("touches nothing when the server refuses the folder, whatever the client asked", () =>
    Effect.gen(function* () {
      const { layers, steps } = folderRemovalHarness(false);
      yield* buildAppUnderTest({ layers });
      const wsUrl = yield* getWsServerUrl("/ws");
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.projectsRemoveWithFolder]({ projectId: folderProject.id }).pipe(
            Effect.result,
          ),
        ),
      );
      assertTrue(result._tag === "Failure");
      assert.deepEqual(steps, []);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("deletes the archived chats shown up to the cutoff over websocket rpc", () =>
    Effect.gen(function* () {
      const dispatched: OrchestrationCommand[] = [];
      const archivedThread = (id: string, archivedAt: string | null) =>
        ({
          id: ThreadId.make(id),
          projectId: ProjectId.make("project-archive-cleanup"),
          title: id,
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          latestTurn: null,
          createdAt: "2026-10-10T00:00:00.000Z",
          updatedAt: "2026-10-12T19:39:23.880Z",
          archivedAt,
          settledOverride: null,
          settledAt: null,
          snoozedUntil: null,
          snoozedAt: null,
          session: null,
          latestUserMessageAt: null,
          hasPendingApprovals: false,
          hasPendingUserInput: false,
          hasActionableProposedPlan: false,
        }) satisfies OrchestrationThreadShell;
      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: {
            getArchivedShellSnapshot: () =>
              Effect.succeed({
                snapshotSequence: 1,
                projects: [],
                threads: [
                  archivedThread("shown", "2026-10-12T19:39:23.880Z"),
                  archivedThread("archived-after-looking", "2026-10-12T19:39:24.000Z"),
                  archivedThread("active", null),
                ],
                updatedAt: "2026-10-12T19:39:24.000Z",
              }),
          },
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return { sequence: dispatched.length };
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const response = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.deleteArchivedThreads]({
            archivedBefore: "2026-10-12T19:39:23.880Z",
          }),
        ),
      );

      assert.deepEqual(response, { deleted: 1, skipped: 0 });
      assert.deepEqual(
        dispatched.flatMap((command) =>
          command.type === "thread.delete" ? [String(command.threadId)] : [],
        ),
        ["shown"],
      );
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("uses only the confirmed archive IDs and snapshot for bulk deletion", () =>
    Effect.gen(function* () {
      const dispatched: OrchestrationCommand[] = [];
      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: {
            getArchivedShellSnapshot: () => Effect.die("Cleanup must not relist the archive"),
          },
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return { sequence: dispatched.length };
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const confirmed = ThreadId.make("confirmed-archive");
      const response = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.deleteArchivedThreads]({
            snapshotSequence: 42,
            threadIds: [confirmed, confirmed],
          }),
        ),
      );

      assert.deepEqual(response, { deleted: 1, skipped: 0 });
      assert.lengthOf(dispatched, 1);
      assert.include(dispatched[0], {
        type: "thread.delete",
        threadId: confirmed,
        archiveSnapshotSequence: 42,
      });
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("creates a missing workspace root during websocket project.create dispatch", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parentDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-project-create-" });
      const missingWorkspaceRoot = path.join(parentDir, "nested", "new-project");

      yield* buildAppUnderTest();

      const wsUrl = yield* getWsServerUrl("/ws");
      const response = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
            type: "project.create",
            commandId: CommandId.make("cmd-project-create-missing-root"),
            projectId: ProjectId.make("project-create-missing-root"),
            title: "New Project",
            workspaceRoot: missingWorkspaceRoot,
            createWorkspaceRootIfMissing: true,
            defaultModelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5-codex",
            },
            createdAt: "2026-01-01T00:00:00.000Z",
          }),
        ),
      );
      const stat = yield* fs.stat(missingWorkspaceRoot);

      assert.isAtLeast(response.sequence, 0);
      assert.equal(stat.type, "Directory");
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "starts storage cleanup with Auto approval in a host-owned workspace and restores its missing folder",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-storage-cleanup-" });
        const expectedRoot = path.join(baseDir, "maintenance", "storage-cleanup");
        const dispatched: OrchestrationCommand[] = [];
        let project: OrchestrationProject | null = null;
        const threads = new Map<ThreadId, OrchestrationThreadShell>();
        const receipts = new Map<CommandId, ThreadId>();
        const utilityModel = {
          instanceId: ProviderInstanceId.make("claude-local"),
          model: "sonnet-5.5",
        };
        yield* buildAppUnderTest({
          config: { baseDir, cwd: path.join(baseDir, "missing-project-on-offline-device") },
          layers: {
            serverSettings: {
              getSettings: Effect.succeed({
                ...DEFAULT_SERVER_SETTINGS,
                textGenerationModelSelection: utilityModel,
              }),
            },
            projectionSnapshotQuery: {
              getActiveProjectByWorkspaceRoot: (workspaceRoot) =>
                Effect.sync(() =>
                  project?.workspaceRoot === workspaceRoot ? Option.some(project) : Option.none(),
                ),
              getThreadShellById: (threadId) =>
                Effect.sync(() => Option.fromUndefinedOr(threads.get(threadId))),
            },
            commandReceipts: {
              getByCommandId: ({ commandId }) =>
                Effect.sync(() => {
                  const threadId = receipts.get(commandId);
                  return threadId
                    ? Option.some({
                        commandId,
                        aggregateKind: "thread" as const,
                        aggregateId: threadId,
                        acceptedAt: DateTime.formatIso(TEST_EPOCH),
                        resultSequence: 3,
                        status: "accepted" as const,
                        error: null,
                      })
                    : Option.none();
                }),
            },
            orchestrationEngine: {
              dispatch: (command) =>
                Effect.gen(function* () {
                  dispatched.push(command);
                  if (command.type === "project.create") {
                    project = {
                      id: command.projectId,
                      title: command.title,
                      workspaceRoot: command.workspaceRoot,
                      defaultModelSelection: command.defaultModelSelection ?? null,
                      scripts: [],
                      createdAt: command.createdAt,
                      updatedAt: command.createdAt,
                      deletedAt: null,
                    };
                  }
                  if (command.type === "thread.create") {
                    threads.set(
                      command.threadId,
                      makeDefaultOrchestrationThreadShell({
                        id: command.threadId,
                        projectId: command.projectId,
                      }),
                    );
                  }
                  if (command.type === "thread.turn.start") {
                    // The provider's cwd must already exist before its start is dispatched.
                    assert.equal(
                      (yield* fs.stat(expectedRoot).pipe(Effect.orDie)).type,
                      "Directory",
                    );
                    receipts.set(command.commandId, command.threadId);
                  }
                  return { sequence: dispatched.length };
                }),
            },
          },
        });
        const wsUrl = yield* getWsServerUrl("/ws");
        const input = {
          commandId: CommandId.make("storage-cleanup-start"),
          threadId: ThreadId.make("storage-cleanup-thread"),
          messageId: MessageId.make("storage-cleanup-message"),
        };
        const first = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) => client[WS_METHODS.serverStartStorageCleanup](input)),
        );
        const retry = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) => client[WS_METHODS.serverStartStorageCleanup](input)),
        );
        assert.deepEqual(retry, first);
        assert.equal(dispatched.filter((c) => c.type === "thread.turn.start").length, 1);
        yield* fs.remove(expectedRoot, { recursive: true });
        const next = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[WS_METHODS.serverStartStorageCleanup]({
              commandId: CommandId.make("storage-cleanup-next"),
              threadId: ThreadId.make("storage-cleanup-next-thread"),
              messageId: MessageId.make("storage-cleanup-next-message"),
            }),
          ),
        );
        assert.equal((yield* fs.stat(expectedRoot)).type, "Directory");
        assert.equal(next.projectId, first.projectId);
        assert.notEqual(next.threadId, first.threadId);
        assert.equal(dispatched.filter((c) => c.type === "project.create").length, 1);
        assert.equal(dispatched.filter((c) => c.type === "thread.create").length, 2);
        const create = dispatched.find((c) => c.type === "project.create");
        assert.equal(create?.title, "Storage cleanup");
        assert.equal(create?.workspaceRoot, expectedRoot);
        assert.notEqual(first.projectId, defaultProjectId);
        const start = dispatched.find((c) => c.type === "thread.turn.start");
        assert.include(start?.message.text ?? "", "login cookies");
        assert.include(start?.message.text ?? "", "live Solla Code databases");
        const cleanupCommands = dispatched.filter(
          (command) => command.type === "thread.create" || command.type === "thread.turn.start",
        );
        assert.equal(cleanupCommands.length, 4);
        for (const command of cleanupCommands) {
          assert.equal(command.runtimeMode, "auto");
          assert.equal(command.interactionMode, "default");
        }
        assert.deepEqual(start?.modelSelection, utilityModel);
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("storage cleanup reports an unusable maintenance path without creating a thread", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-storage-cleanup-blocked-" });
      yield* fs.makeDirectory(path.join(baseDir, "maintenance"));
      yield* fs.writeFileString(
        path.join(baseDir, "maintenance", "storage-cleanup"),
        "preserve this file",
      );
      const dispatch = vi.fn(() => Effect.succeed({ sequence: 1 }));
      yield* buildAppUnderTest({
        config: { baseDir },
        layers: { orchestrationEngine: { dispatch } },
      });
      const wsUrl = yield* getWsServerUrl("/ws");
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.serverStartStorageCleanup]({
            commandId: CommandId.make("storage-cleanup-blocked"),
            threadId: ThreadId.make("storage-cleanup-blocked-thread"),
            messageId: MessageId.make("storage-cleanup-blocked-message"),
          }),
        ).pipe(Effect.result),
      );
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") assert.equal(result.failure._tag, "StorageCleanupStartError");
      assert.equal(dispatch.mock.calls.length, 0);
      assert.equal(
        yield* fs.readFileString(path.join(baseDir, "maintenance", "storage-cleanup")),
        "preserve this file",
      );
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("asks existing project chats to clean storage with their own session settings", () =>
    Effect.gen(function* () {
      const now = DateTime.formatIso(TEST_EPOCH);
      const project = makeDefaultOrchestrationReadModel().projects[0]!;
      const cleanupProject = {
        ...project,
        id: ProjectId.make("maintenance"),
        workspaceRoot: "/tmp/solla/maintenance/storage-cleanup",
      };
      const primary = makeDefaultOrchestrationThreadShell({
        latestUserMessageAt: now,
        runtimeMode: "approval-required",
        interactionMode: "plan",
      });
      const side = {
        ...primary,
        id: ThreadId.make("side"),
        isSideChat: true,
        sideChatParentThreadId: primary.id,
        interactionMode: "agent" as const,
      };
      const orphanedSide = {
        ...primary,
        id: ThreadId.make("orphaned-side"),
        isSideChat: true,
        sideChatParentThreadId: ThreadId.make("deleted-parent"),
      };
      const archivedParent = { ...primary, id: ThreadId.make("archived"), archivedAt: now };
      const archivedParentSide = {
        ...primary,
        id: ThreadId.make("archived-parent-side"),
        isSideChat: true,
        sideChatParentThreadId: archivedParent.id,
      };
      const commands = new Map<string, OrchestrationCommand>();
      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: {
            getShellSnapshot: () =>
              Effect.succeed({
                snapshotSequence: 1,
                projects: [project, cleanupProject],
                threads: [
                  primary,
                  side,
                  orphanedSide,
                  archivedParentSide,
                  { ...primary, id: ThreadId.make("waiting"), hasPendingUserInput: true },
                  {
                    ...primary,
                    id: ThreadId.make("snoozed"),
                    snoozedUntil: "2099-01-01T00:00:00.000Z",
                  },
                  archivedParent,
                  { ...primary, id: ThreadId.make("draft"), latestUserMessageAt: null },
                  { ...primary, id: ThreadId.make("maintenance"), projectId: cleanupProject.id },
                ],
                updatedAt: now,
              }),
          },
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                commands.set(command.commandId, command);
                return { sequence: commands.size };
              }),
          },
        },
      });
      const wsUrl = yield* getWsServerUrl("/ws");
      const first = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          Effect.gen(function* () {
            const ask = client[WS_METHODS.serverAskChatsToCleanStorage]({
              commandId: CommandId.make("cleanup-batch"),
            });
            assert.deepEqual(yield* ask, { requested: 2, skipped: 5, failed: 0 });
            const dispatched = [...commands.values()];
            assert.deepEqual(yield* ask, { requested: 2, skipped: 5, failed: 0 });
            assert.deepEqual([...commands.values()], dispatched);
            return dispatched;
          }),
        ),
      );
      for (const [index, command] of first.entries()) {
        assert.equal(command.type, "thread.turn.start");
        if (command.type !== "thread.turn.start") continue;
        const thread = index === 0 ? primary : side;
        assert.equal(command.threadId, thread.id);
        assert.equal(command.interactionMode, thread.interactionMode);
        assert.equal(command.runtimeMode, thread.runtimeMode);
        assert.isUndefined(command.modelSelection);
        assert.include(command.message.text, "Check ownership and activity");
        assert.equal(command.message.inputOrigin, "agent-loop");
        assert.match(command.message.messageId, /^held-user-message:project-storage-cleanup:/u);
      }
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("reads, schedules, and cancels database compaction over websocket", () =>
    Effect.gen(function* () {
      const idle: DatabaseStorageStatus = {
        fileBytes: 4096 * 10,
        walBytes: 0,
        pageSize: 4096,
        pageCount: 10,
        freePageCount: 6,
        liveBytes: 4096 * 4,
        reclaimableBytes: 4096 * 6,
        requiredFreeBytes: 600_000_000,
        availableDiskBytes: 1_000_000_000,
        estimatedSeconds: 5,
        scheduled: null,
        lastResult: null,
      };
      const scheduledStatus: DatabaseStorageStatus = {
        ...idle,
        scheduled: {
          requestedAt: "2026-10-24T10:00:00.000Z",
          deferredAt: null,
          deferredReason: null,
        },
      };
      const calls: string[] = [];
      yield* buildAppUnderTest({
        layers: {
          databaseStorage: {
            status: Effect.sync(() => calls.push("status")).pipe(Effect.as(idle)),
            schedule: Effect.sync(() => calls.push("schedule")).pipe(Effect.as(scheduledStatus)),
            cancel: Effect.sync(() => calls.push("cancel")).pipe(Effect.as(idle)),
          },
        },
      });
      const wsUrl = yield* getWsServerUrl("/ws");
      const [status, scheduled, cancelled] = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          Effect.all([
            client[WS_METHODS.serverGetDatabaseStorage]({}),
            client[WS_METHODS.serverScheduleDatabaseCompaction]({}),
            client[WS_METHODS.serverCancelDatabaseCompaction]({}),
          ]),
        ),
      );
      assert.deepEqual(status, idle);
      assert.deepEqual(scheduled, scheduledStatus);
      assert.deepEqual(cancelled, idle);
      assert.deepEqual(calls, ["status", "schedule", "cancel"]);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "previews empty chat history and rejects reuse of its confirmation over websocket",
    () =>
      Effect.gen(function* () {
        yield* buildAppUnderTest();
        const wsUrl = yield* getWsServerUrl("/ws");
        yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            Effect.gen(function* () {
              const preview = yield* client[WS_METHODS.serverPreviewChatHistoryCleanup]({
                days: 30,
              });
              assert.equal(preview.chatCount, 0);
              assert.equal(preview.estimatedDatabaseBytes, 0);
              assert.equal(preview.estimatedAttachmentBytes, 0);
              const input = { previewId: preview.previewId };
              assert.deepEqual(yield* client[WS_METHODS.serverDeleteChatHistory](input), {
                deletedCount: 0,
                skippedCount: 0,
              });
              const rejected = yield* Effect.flip(
                client[WS_METHODS.serverDeleteChatHistory](input),
              );
              assert.equal(rejected._tag, "ChatHistoryCleanupError");
            }),
          ),
        );
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("starts host repair through websocket and reuses its hostname workspace", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const dispatchedCommands: OrchestrationCommand[] = [];
      const normalizedWorkspaceRoots: Array<{
        readonly workspaceRoot: string;
        readonly createIfMissing: boolean;
      }> = [];
      let repairProject: OrchestrationProject | null = null;
      let repairThreadId: ThreadId | null = null;
      const sourceError = "ENOSPC: provider startup exhausted the host disk";
      const now = "2026-08-26T12:00:00.000Z";

      yield* buildAppUnderTest({
        layers: {
          workspacePaths: {
            normalizeWorkspaceRoot: (workspaceRoot, options) =>
              Effect.sync(() => {
                normalizedWorkspaceRoots.push({
                  workspaceRoot,
                  createIfMissing: options?.createIfMissing === true,
                });
                return workspaceRoot;
              }),
            resolveRelativePathWithinRoot: (input) =>
              Effect.succeed({
                absolutePath: path.join(input.workspaceRoot, input.relativePath),
                relativePath: input.relativePath,
              }),
          },
          projectionSnapshotQuery: {
            getThreadShellById: (threadId) =>
              Effect.succeed(
                threadId === defaultThreadId
                  ? Option.some(
                      makeDefaultOrchestrationThreadShell({
                        id: defaultThreadId,
                        session: {
                          threadId: defaultThreadId,
                          status: "error",
                          providerName: "codex",
                          runtimeMode: "full-access",
                          activeTurnId: null,
                          lastError: sourceError,
                          updatedAt: now,
                        },
                      }),
                    )
                  : Option.none(),
              ),
            getActiveProjectByWorkspaceRoot: (workspaceRoot) =>
              Effect.sync(() =>
                repairProject?.workspaceRoot === workspaceRoot
                  ? Option.some(repairProject)
                  : Option.none(),
              ),
            getFirstActiveThreadIdByProjectId: (projectId) =>
              Effect.sync(() =>
                repairProject?.id === projectId && repairThreadId !== null
                  ? Option.some(repairThreadId)
                  : Option.none(),
              ),
          },
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                dispatchedCommands.push(command);
                if (command.type === "project.create") {
                  repairProject = {
                    id: command.projectId,
                    title: command.title,
                    workspaceRoot: command.workspaceRoot,
                    defaultModelSelection: command.defaultModelSelection ?? null,
                    scripts: [],
                    createdAt: command.createdAt,
                    updatedAt: command.createdAt,
                    deletedAt: null,
                  };
                }
                if (command.type === "thread.create") {
                  repairThreadId = command.threadId;
                }
                return { sequence: dispatchedCommands.length };
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const first = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.serverStartHostRepair]({ sourceThreadId: defaultThreadId }),
        ),
      );
      const second = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.serverStartHostRepair]({ sourceThreadId: defaultThreadId }),
        ),
      );

      const projectCreates = dispatchedCommands.filter(
        (command) => command.type === "project.create",
      );
      const threadCreates = dispatchedCommands.filter(
        (command) => command.type === "thread.create",
      );
      const turnStarts = dispatchedCommands.filter(
        (command) => command.type === "thread.turn.start",
      );
      const projectCreate = projectCreates[0];
      const threadCreate = threadCreates[0];
      const firstTurn = turnStarts[0];
      if (
        projectCreate?.type !== "project.create" ||
        threadCreate?.type !== "thread.create" ||
        firstTurn?.type !== "thread.turn.start"
      ) {
        return assert.fail("Expected host repair project, thread, and turn commands");
      }

      const expectedProjectTitle = hostRepairWorkspaceName(NodeOS.hostname());
      const expectedWorkspaceRoot = path.join(NodeOS.homedir(), expectedProjectTitle);
      assert.equal(first.projectTitle, expectedProjectTitle);
      assert.equal(first.workspaceRoot, expectedWorkspaceRoot);
      assert.equal(first.reusedProject, false);
      assert.equal(first.reusedThread, false);
      assert.equal(second.projectId, first.projectId);
      assert.equal(second.threadId, first.threadId);
      assert.equal(second.reusedProject, true);
      assert.equal(second.reusedThread, true);
      assert.equal(projectCreates.length, 1);
      assert.equal(threadCreates.length, 1);
      assert.equal(turnStarts.length, 2);
      assert.deepEqual(normalizedWorkspaceRoots, [
        { workspaceRoot: expectedWorkspaceRoot, createIfMissing: true },
      ]);
      assert.equal(projectCreate.title, expectedProjectTitle);
      assert.equal(projectCreate.workspaceRoot, expectedWorkspaceRoot);
      assert.equal(projectCreate.createWorkspaceRootIfMissing, true);
      assert.equal(threadCreate.projectId, projectCreate.projectId);
      assert.equal(threadCreate.runtimeMode, "approval-required");
      assert.equal(threadCreate.interactionMode, "agent");
      assert.equal(firstTurn.threadId, threadCreate.threadId);
      assert.equal(firstTurn.runtimeMode, "approval-required");
      assert.equal(firstTurn.interactionMode, "agent");
      assert.include(firstTurn.message.text, sourceError);
      assert.include(firstTurn.message.text, "exact PID, parent PID, process start time");
      assert.include(firstTurn.message.text, "Never kill by a broad name/path pattern");
      assert.include(firstTurn.message.text, "live userdata database as read-only");
      assert.include(firstTurn.message.text, "exact before/after measurements");
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("routes websocket rpc projects.writeFile errors", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-project-write-" });

      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: registeredWorkspaceProjectionLayer(workspaceDir),
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.projectsWriteFile]({
            cwd: workspaceDir,
            relativePath: "../escape.txt",
            contents: "nope",
          }),
        ).pipe(Effect.result),
      );

      if (result._tag !== "Failure" || result.failure._tag !== "ProjectWriteFileError") {
        assert.fail("Expected a ProjectWriteFileError");
      }
      const writeError = result.failure;
      assert.equal(
        writeError.message,
        `Failed to write workspace file '../escape.txt' in '${workspaceDir}'.`,
      );
      assert.equal(writeError.cwd, workspaceDir);
      assert.equal(writeError.relativePath, "../escape.txt");
      assert.equal(writeError.failure, "workspace_path_outside_root");
      assert.isDefined(writeError.cause);
      assert.notProperty(writeError, "contents");
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("routes websocket rpc shell.openInEditor", () =>
    Effect.gen(function* () {
      let openedInput: { cwd: string; editor: EditorId } | null = null;
      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: registeredWorkspaceProjectionLayer("/tmp/project"),
          externalLauncher: {
            launchEditor: (input) =>
              Effect.sync(() => {
                openedInput = input;
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.shellOpenInEditor]({
            cwd: "/tmp/project",
            editor: "cursor",
          }),
        ),
      );

      assert.deepEqual(openedInput, { cwd: "/tmp/project", editor: "cursor" });
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("routes websocket rpc shell.openInEditor errors", () =>
    Effect.gen(function* () {
      const externalLauncherError = new ExternalLauncherCommandNotFoundError({
        editor: "cursor",
        command: "cursor",
      });
      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: registeredWorkspaceProjectionLayer("/tmp/project"),
          externalLauncher: {
            launchEditor: () => Effect.fail(externalLauncherError),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.shellOpenInEditor]({
            cwd: "/tmp/project",
            editor: "cursor",
          }),
        ).pipe(Effect.result),
      );

      assertFailure(result, externalLauncherError);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "rejects unregistered cwd and sensitive paths on projects.* and shell.openInEditor RPCs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const registeredDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-registered-" });
        const unregisteredDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-ws-unregistered-",
        });
        yield* fs.writeFileString(path.join(unregisteredDir, "secret.txt"), "top-secret");

        let launchedTarget: string | null = null;
        yield* buildAppUnderTest({
          layers: {
            projectionSnapshotQuery: registeredWorkspaceProjectionLayer(registeredDir),
            externalLauncher: {
              launchEditor: (input) =>
                Effect.sync(() => {
                  launchedTarget = input.cwd;
                }),
            },
          },
        });

        const wsUrl = yield* getWsServerUrl("/ws");
        const results = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            Effect.all({
              listUnregistered: client[WS_METHODS.projectsListEntries]({
                cwd: unregisteredDir,
              }).pipe(Effect.result),
              readUnregistered: client[WS_METHODS.projectsReadFile]({
                cwd: unregisteredDir,
                relativePath: "secret.txt",
              }).pipe(Effect.result),
              writeUnregistered: client[WS_METHODS.projectsWriteFile]({
                cwd: unregisteredDir,
                relativePath: "pwned.txt",
                contents: "nope",
              }).pipe(Effect.result),
              deleteUnregistered: client[WS_METHODS.projectsDeleteEntry]({
                cwd: unregisteredDir,
                relativePath: "secret.txt",
              }).pipe(Effect.result),
              editorUnregistered: client[WS_METHODS.shellOpenInEditor]({
                cwd: unregisteredDir,
                editor: "cursor",
              }).pipe(Effect.result),
              editorFlagInjection: client[WS_METHODS.shellOpenInEditor]({
                cwd: "--inspect-brk=0",
                editor: "cursor",
              }).pipe(Effect.result),
              editorRegistered: client[WS_METHODS.shellOpenInEditor]({
                cwd: `${registeredDir}/index.ts:10:2`,
                editor: "cursor",
              }).pipe(Effect.result),
              lspUnregistered: client[WS_METHODS.codeLspStatus]({
                cwd: unregisteredDir,
              }).pipe(Effect.result),
              codeGitUnregistered: client[WS_METHODS.codeGitBlame]({
                cwd: unregisteredDir,
                relativePath: "secret.txt",
              }).pipe(Effect.result),
              codeDebugUnregistered: client[WS_METHODS.codeDebugDetectConfigs]({
                cwd: unregisteredDir,
              }).pipe(Effect.result),
              vcsRefreshUnregistered: client[WS_METHODS.vcsRefreshStatus]({
                cwd: unregisteredDir,
              }).pipe(Effect.result),
              vcsInitUnregistered: client[WS_METHODS.vcsInit]({
                cwd: unregisteredDir,
              }).pipe(Effect.result),
              subscribeVcsUnregistered: client[WS_METHODS.subscribeVcsStatus]({
                cwd: unregisteredDir,
              }).pipe(Stream.runCollect, Effect.result),
              publishRepoUnregistered: client[WS_METHODS.sourceControlPublishRepository]({
                cwd: unregisteredDir,
                provider: "github",
                repository: "octocat/demo",
                visibility: "private",
              }).pipe(Effect.result),
              inspectExecUnregistered: client[WS_METHODS.shellInspectExecutable]({
                path: path.join(unregisteredDir, "secret.txt"),
              }).pipe(Effect.result),
            }),
          ),
        );

        assert.equal(results.listUnregistered._tag, "Failure");
        assert.equal(results.readUnregistered._tag, "Failure");
        assert.equal(results.writeUnregistered._tag, "Failure");
        assert.equal(results.deleteUnregistered._tag, "Failure");
        assert.equal(results.editorUnregistered._tag, "Failure");
        assert.equal(results.editorFlagInjection._tag, "Failure");
        assert.equal(results.editorRegistered._tag, "Success");
        assert.equal(launchedTarget, `${registeredDir}/index.ts:10:2`);
        assert.equal(results.lspUnregistered._tag, "Failure");
        assert.equal(results.codeGitUnregistered._tag, "Failure");
        assert.equal(results.codeDebugUnregistered._tag, "Failure");
        assert.equal(results.vcsRefreshUnregistered._tag, "Failure");
        assert.equal(results.vcsInitUnregistered._tag, "Failure");
        assert.equal(results.subscribeVcsUnregistered._tag, "Failure");
        assert.equal(results.publishRepoUnregistered._tag, "Failure");
        assert.equal(results.inspectExecUnregistered._tag, "Failure");
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "allows shell.inspectExecutable for a thread-referenced external file while rejecting unreferenced ones",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const registeredDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-registered-" });
        const externalDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ws-external-" });
        const mentionedFile = path.join(externalDir, "plan.md");
        const unmentionedFile = path.join(externalDir, "secret.txt");
        yield* fs.writeFileString(mentionedFile, "# Plan\n");
        yield* fs.writeFileString(unmentionedFile, "secret\n");

        const threadId = ThreadId.make("thread-ext-inspect");
        const baseProjection = registeredWorkspaceProjectionLayer(registeredDir);
        yield* buildAppUnderTest({
          layers: {
            projectionSnapshotQuery: {
              ...baseProjection,
              listThreadAssistantMessagesMentioning: (requestedThreadId) =>
                Effect.succeed(
                  requestedThreadId === threadId
                    ? [
                        {
                          id: MessageId.make("msg-ext-inspect"),
                          role: "assistant" as const,
                          text: `Updated [plan.md](file://${mentionedFile})`,
                          turnId: null,
                          streaming: false,
                          createdAt: "2026-01-01T00:00:00.000Z",
                          updatedAt: "2026-01-01T00:00:00.000Z",
                        },
                      ]
                    : [],
                ),
            },
          },
        });

        const wsUrl = yield* getWsServerUrl("/ws");
        const results = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            Effect.all({
              mentioned: client[WS_METHODS.shellInspectExecutable]({
                path: mentionedFile,
                threadId,
              }).pipe(Effect.result),
              unmentioned: client[WS_METHODS.shellInspectExecutable]({
                path: unmentionedFile,
                threadId,
              }).pipe(Effect.result),
            }),
          ),
        );

        assert.equal(results.mentioned._tag, "Success");
        if (results.mentioned._tag === "Success") {
          assert.deepEqual(results.mentioned.success, { kind: "ordinary" });
        }
        assert.equal(results.unmentioned._tag, "Failure");
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("routes websocket rpc git methods", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        config: {
          cwd: "/tmp/repo",
        },
        layers: {
          projectionSnapshotQuery: registeredWorkspaceProjectionLayer("/tmp/repo", "/tmp/wt"),
          vcsDriver: {
            isInsideWorkTree: () => Effect.succeed(true),
          },
          gitManager: {
            invalidateLocalStatus: () => Effect.void,
            invalidateRemoteStatus: () => Effect.void,
            invalidateStatus: () => Effect.void,
            localStatus: () =>
              Effect.succeed({
                isRepo: true,
                hasPrimaryRemote: true,
                isDefaultRef: true,
                refName: "main",
                hasWorkingTreeChanges: false,
                workingTree: { files: [], insertions: 0, deletions: 0 },
              }),
            remoteStatus: () =>
              Effect.succeed({
                hasUpstream: true,
                aheadCount: 0,
                behindCount: 0,
                pr: null,
              }),
            status: () =>
              Effect.succeed({
                isRepo: true,
                hasPrimaryRemote: true,
                isDefaultRef: true,
                refName: "main",
                hasWorkingTreeChanges: false,
                workingTree: { files: [], insertions: 0, deletions: 0 },
                hasUpstream: true,
                aheadCount: 0,
                behindCount: 0,
                pr: null,
              }),
            runStackedAction: (input, options) =>
              Effect.gen(function* () {
                const result = {
                  action: "commit" as const,
                  branch: { status: "skipped_not_requested" as const },
                  commit: {
                    status: "created" as const,
                    commitSha: "abc123",
                    subject: "feat: demo",
                  },
                  push: { status: "skipped_not_requested" as const },
                  pr: { status: "skipped_not_requested" as const },
                  toast: {
                    title: "Committed abc123",
                    description: "feat: demo",
                    cta: {
                      kind: "run_action" as const,
                      label: "Push",
                      action: {
                        kind: "push" as const,
                      },
                    },
                  },
                };

                yield* (
                  options?.progressReporter?.publish({
                    actionId: options.actionId ?? input.actionId,
                    cwd: input.cwd,
                    action: input.action,
                    kind: "phase_started",
                    phase: "commit",
                    label: "Committing...",
                  }) ?? Effect.void
                );

                yield* (
                  options?.progressReporter?.publish({
                    actionId: options.actionId ?? input.actionId,
                    cwd: input.cwd,
                    action: input.action,
                    kind: "action_finished",
                    result,
                  }) ?? Effect.void
                );

                return result;
              }),
            resolvePullRequest: () =>
              Effect.succeed({
                pullRequest: {
                  number: 1,
                  title: "Demo PR",
                  url: "https://example.com/pr/1",
                  baseBranch: "main",
                  headBranch: "feature/demo",
                  state: "open",
                },
              }),
            preparePullRequestThread: () =>
              Effect.succeed({
                pullRequest: {
                  number: 1,
                  title: "Demo PR",
                  url: "https://example.com/pr/1",
                  baseBranch: "main",
                  headBranch: "feature/demo",
                  state: "open",
                },
                branch: "feature/demo",
                worktreePath: null,
              }),
          },
          gitVcsDriver: {
            pullCurrentBranch: () =>
              Effect.succeed({
                status: "pulled",
                refName: "main",
                upstreamRef: "origin/main",
              }),
            listRefs: () =>
              Effect.succeed({
                refs: [
                  {
                    name: "main",
                    current: true,
                    isDefault: true,
                    worktreePath: null,
                  },
                ],
                isRepo: true,
                hasPrimaryRemote: true,
                nextCursor: null,
                totalCount: 1,
              }),
            createWorktree: () =>
              Effect.succeed({
                worktree: { path: "/tmp/wt", refName: "feature/demo" },
              }),
            removeWorktree: () => Effect.void,
            createRef: (input) => Effect.succeed({ refName: input.refName }),
            switchRef: (input) => Effect.succeed({ refName: input.refName }),
            discardFile: () => Effect.void,
          },
          vcsStatusBroadcaster: {
            refreshStatus: () =>
              Effect.succeed({
                isRepo: true,
                hasPrimaryRemote: true,
                isDefaultRef: true,
                refName: "main",
                hasWorkingTreeChanges: false,
                workingTree: { files: [], insertions: 0, deletions: 0 },
                hasUpstream: true,
                aheadCount: 0,
                behindCount: 0,
                pr: null,
              }),
          },
          reviewService: {
            getDiffPreview: (input) =>
              Effect.succeed({
                cwd: input.cwd,
                generatedAt: DateTime.nowUnsafe(),
                sources: [
                  {
                    id: "working-tree",
                    kind: "working-tree",
                    title: "Dirty worktree",
                    baseRef: "HEAD",
                    headRef: null,
                    diff: "dirty-diff",
                    diffHash: "hash-dirty",
                    truncated: false,
                  },
                  {
                    id: "branch-range",
                    kind: "branch-range",
                    title: "Against main",
                    baseRef: "main",
                    headRef: "feature/demo",
                    diff: "base-diff",
                    diffHash: "hash-base",
                    truncated: false,
                  },
                ],
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");

      const pull = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) => client[WS_METHODS.vcsPull]({ cwd: "/tmp/repo" })),
      );
      assert.equal(pull.status, "pulled");

      const refreshedStatus = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.vcsRefreshStatus]({ cwd: "/tmp/repo" }),
        ),
      );
      assert.equal(refreshedStatus.isRepo, true);

      const stackedEvents = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.gitRunStackedAction]({
            actionId: "action-1",
            cwd: "/tmp/repo",
            action: "commit",
          }).pipe(
            Stream.runCollect,
            Effect.map((events) => Array.from(events)),
          ),
        ),
      );
      const lastStackedEvent = stackedEvents.at(-1);
      assert.equal(lastStackedEvent?.kind, "action_finished");
      if (lastStackedEvent?.kind === "action_finished") {
        assert.equal(lastStackedEvent.result.action, "commit");
      }

      const resolvedPr = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.gitResolvePullRequest]({
            cwd: "/tmp/repo",
            reference: "1",
          }),
        ),
      );
      assert.equal(resolvedPr.pullRequest.number, 1);

      const prepared = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.gitPreparePullRequestThread]({
            cwd: "/tmp/repo",
            reference: "1",
            mode: "local",
          }),
        ),
      );
      assert.equal(prepared.branch, "feature/demo");

      const refs = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) => client[WS_METHODS.vcsListRefs]({ cwd: "/tmp/repo" })),
      );
      assert.equal(refs.refs[0]?.name, "main");

      const worktree = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.vcsCreateWorktree]({
            cwd: "/tmp/repo",
            refName: "main",
            path: null,
          }),
        ),
      );
      assert.equal(worktree.worktree.refName, "feature/demo");

      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.vcsRemoveWorktree]({
            cwd: "/tmp/repo",
            path: "/tmp/wt",
          }),
        ),
      );

      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.vcsCreateRef]({
            cwd: "/tmp/repo",
            refName: "feature/new",
          }),
        ),
      );

      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.vcsSwitchRef]({
            cwd: "/tmp/repo",
            refName: "main",
          }),
        ),
      );

      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.vcsDiscardFile]({
            cwd: "/tmp/repo",
            relativePath: "src/app.ts",
          }),
        ),
      );

      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.vcsInit]({
            cwd: "/tmp/repo",
          }),
        ),
      );

      const diffPreview = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.reviewGetDiffPreview]({ cwd: "/tmp/repo" }),
        ),
      );
      assert.equal(diffPreview.sources[0]?.diff, "dirty-diff");
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("routes websocket rpc git.pull errors", () =>
    Effect.gen(function* () {
      const gitError = new GitCommandError({
        operation: "pull",
        command: "git pull --ff-only",
        cwd: "/tmp/repo",
        detail: "upstream missing",
      });
      let invalidationCalls = 0;
      let statusCalls = 0;
      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: registeredWorkspaceProjectionLayer("/tmp/repo"),
          gitVcsDriver: {
            pullCurrentBranch: () => Effect.fail(gitError),
          },
          gitManager: {
            invalidateLocalStatus: () =>
              Effect.sync(() => {
                invalidationCalls += 1;
              }),
            invalidateRemoteStatus: () =>
              Effect.sync(() => {
                invalidationCalls += 1;
              }),
            invalidateStatus: () =>
              Effect.sync(() => {
                invalidationCalls += 1;
              }),
            localStatus: () =>
              Effect.succeed({
                isRepo: true,
                hasPrimaryRemote: true,
                isDefaultRef: true,
                refName: "main",
                hasWorkingTreeChanges: true,
                workingTree: { files: [], insertions: 0, deletions: 0 },
              }),
            remoteStatus: () =>
              Effect.sync(() => {
                statusCalls += 1;
                return {
                  hasUpstream: true,
                  aheadCount: 0,
                  behindCount: 0,
                  pr: null,
                };
              }),
            status: () =>
              Effect.sync(() => {
                statusCalls += 1;
                return {
                  isRepo: true,
                  hasPrimaryRemote: true,
                  isDefaultRef: true,
                  refName: "main",
                  hasWorkingTreeChanges: true,
                  workingTree: { files: [], insertions: 0, deletions: 0 },
                  hasUpstream: true,
                  aheadCount: 0,
                  behindCount: 0,
                  pr: null,
                };
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) => client[WS_METHODS.vcsPull]({ cwd: "/tmp/repo" })).pipe(
          Effect.result,
        ),
      );

      assertFailure(result, gitError);
      assert.equal(invalidationCalls, 0);
      assert.equal(statusCalls, 0);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("routes websocket rpc git.runStackedAction errors after refreshing git status", () =>
    Effect.gen(function* () {
      const gitError = new GitCommandError({
        operation: "commit",
        command: "git commit",
        cwd: "/tmp/repo",
        detail: "nothing to commit",
      });
      let invalidationCalls = 0;
      let statusCalls = 0;
      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: registeredWorkspaceProjectionLayer("/tmp/repo"),
          gitManager: {
            invalidateLocalStatus: () =>
              Effect.sync(() => {
                invalidationCalls += 1;
              }),
            invalidateRemoteStatus: () =>
              Effect.sync(() => {
                invalidationCalls += 1;
              }),
            invalidateStatus: () =>
              Effect.sync(() => {
                invalidationCalls += 1;
              }),
            localStatus: () =>
              Effect.succeed({
                isRepo: true,
                hasPrimaryRemote: true,
                isDefaultRef: false,
                refName: "feature/demo",
                hasWorkingTreeChanges: true,
                workingTree: { files: [], insertions: 0, deletions: 0 },
              }),
            remoteStatus: () =>
              Effect.sync(() => {
                statusCalls += 1;
                return {
                  hasUpstream: true,
                  aheadCount: 0,
                  behindCount: 0,
                  pr: null,
                };
              }),
            status: () =>
              Effect.sync(() => {
                statusCalls += 1;
                return {
                  isRepo: true,
                  hasPrimaryRemote: true,
                  isDefaultRef: false,
                  refName: "feature/demo",
                  hasWorkingTreeChanges: true,
                  workingTree: { files: [], insertions: 0, deletions: 0 },
                  hasUpstream: true,
                  aheadCount: 0,
                  behindCount: 0,
                  pr: null,
                };
              }),
            runStackedAction: () => Effect.fail(gitError),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.gitRunStackedAction]({
            actionId: "action-1",
            cwd: "/tmp/repo",
            action: "commit",
          }).pipe(Stream.runCollect, Effect.result),
        ),
      );

      assertFailure(result, gitError);
      assert.equal(invalidationCalls, 0);
      assert.equal(statusCalls, 0);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("completes websocket rpc git.pull before background git status refresh finishes", () =>
    Effect.gen(function* () {
      const releaseRemoteStatus = yield* Deferred.make<void>();
      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: registeredWorkspaceProjectionLayer("/tmp/repo"),
          gitVcsDriver: {
            pullCurrentBranch: () =>
              Effect.succeed({
                status: "pulled" as const,
                refName: "main",
                upstreamRef: "origin/main",
              }),
          },
          gitManager: {
            invalidateLocalStatus: () => Effect.void,
            invalidateRemoteStatus: () => Effect.void,
            invalidateStatus: () => Effect.void,
            localStatus: () =>
              Effect.succeed({
                isRepo: true,
                hasPrimaryRemote: true,
                isDefaultRef: true,
                refName: "main",
                hasWorkingTreeChanges: false,
                workingTree: { files: [], insertions: 0, deletions: 0 },
              }),
            remoteStatus: () =>
              Deferred.await(releaseRemoteStatus).pipe(
                Effect.as({
                  hasUpstream: true,
                  aheadCount: 0,
                  behindCount: 0,
                  pr: null,
                }),
              ),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) => client[WS_METHODS.vcsPull]({ cwd: "/tmp/repo" })),
      ).pipe(Effect.ensuring(Deferred.succeed(releaseRemoteStatus, undefined)));

      assert.equal(result.status, "pulled");
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "completes websocket rpc git.runStackedAction before background git status refresh finishes",
    () =>
      Effect.gen(function* () {
        const releaseRemoteStatus = yield* Deferred.make<void>();
        yield* buildAppUnderTest({
          layers: {
            projectionSnapshotQuery: registeredWorkspaceProjectionLayer("/tmp/repo"),
            vcsDriver: {
              isInsideWorkTree: () => Effect.succeed(true),
            },
            gitManager: {
              invalidateLocalStatus: () => Effect.void,
              invalidateRemoteStatus: () => Effect.void,
              invalidateStatus: () => Effect.void,
              localStatus: () =>
                Effect.succeed({
                  isRepo: true,
                  hasPrimaryRemote: true,
                  isDefaultRef: false,
                  refName: "feature/demo",
                  hasWorkingTreeChanges: false,
                  workingTree: { files: [], insertions: 0, deletions: 0 },
                }),
              remoteStatus: () =>
                Deferred.await(releaseRemoteStatus).pipe(
                  Effect.as({
                    hasUpstream: true,
                    aheadCount: 0,
                    behindCount: 0,
                    pr: null,
                  }),
                ),
              runStackedAction: () =>
                Effect.succeed({
                  action: "commit" as const,
                  branch: { status: "skipped_not_requested" as const },
                  commit: {
                    status: "created" as const,
                    commitSha: "abc123",
                    subject: "feat: demo",
                  },
                  push: { status: "skipped_not_requested" as const },
                  pr: { status: "skipped_not_requested" as const },
                  toast: {
                    title: "Committed abc123",
                    description: "feat: demo",
                    cta: {
                      kind: "run_action" as const,
                      label: "Push",
                      action: {
                        kind: "push" as const,
                      },
                    },
                  },
                }),
            },
          },
        });

        const wsUrl = yield* getWsServerUrl("/ws");
        yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[WS_METHODS.gitRunStackedAction]({
              actionId: "action-1",
              cwd: "/tmp/repo",
              action: "commit",
            }).pipe(Stream.runCollect),
          ),
        ).pipe(Effect.ensuring(Deferred.succeed(releaseRemoteStatus, undefined)));
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "starts a background local git status refresh after a successful git.runStackedAction",
    () =>
      Effect.gen(function* () {
        const localRefreshStarted = yield* Deferred.make<void>();
        const releaseRemoteStatus = yield* Deferred.make<void>();

        yield* buildAppUnderTest({
          layers: {
            projectionSnapshotQuery: registeredWorkspaceProjectionLayer("/tmp/repo"),
            vcsDriver: {
              isInsideWorkTree: () => Effect.succeed(true),
            },
            gitManager: {
              invalidateLocalStatus: () => Effect.void,
              invalidateRemoteStatus: () => Effect.void,
              invalidateStatus: () => Effect.void,
              localStatus: () =>
                Deferred.succeed(localRefreshStarted, undefined).pipe(
                  Effect.ignore,
                  Effect.andThen(
                    Effect.succeed({
                      isRepo: true,
                      hasPrimaryRemote: true,
                      isDefaultRef: false,
                      refName: "feature/demo",
                      hasWorkingTreeChanges: false,
                      workingTree: { files: [], insertions: 0, deletions: 0 },
                    }),
                  ),
                ),
              remoteStatus: () =>
                Deferred.await(releaseRemoteStatus).pipe(
                  Effect.as({
                    hasUpstream: true,
                    aheadCount: 0,
                    behindCount: 0,
                    pr: null,
                  }),
                ),
              runStackedAction: () =>
                Effect.succeed({
                  action: "commit" as const,
                  branch: { status: "skipped_not_requested" as const },
                  commit: {
                    status: "created" as const,
                    commitSha: "abc123",
                    subject: "feat: demo",
                  },
                  push: { status: "skipped_not_requested" as const },
                  pr: { status: "skipped_not_requested" as const },
                  toast: {
                    title: "Committed abc123",
                    description: "feat: demo",
                    cta: {
                      kind: "run_action" as const,
                      label: "Push",
                      action: {
                        kind: "push" as const,
                      },
                    },
                  },
                }),
            },
          },
        });

        const wsUrl = yield* getWsServerUrl("/ws");
        yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[WS_METHODS.gitRunStackedAction]({
              actionId: "action-1",
              cwd: "/tmp/repo",
              action: "commit",
            }).pipe(Stream.runCollect),
          ),
        );

        yield* Deferred.await(localRefreshStarted).pipe(
          Effect.ensuring(Deferred.succeed(releaseRemoteStatus, undefined)),
        );
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("routes websocket rpc orchestration methods", () =>
    Effect.gen(function* () {
      const now = "2026-01-01T00:00:00.000Z";
      const snapshot = {
        snapshotSequence: 1,
        updatedAt: now,
        projects: [
          {
            id: ProjectId.make("project-a"),
            title: "Project A",
            workspaceRoot: "/tmp/project-a",
            defaultModelSelection,
            scripts: [],
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
          },
        ],
        threads: [
          {
            id: ThreadId.make("thread-1"),
            projectId: ProjectId.make("project-a"),
            title: "Thread A",
            modelSelection: defaultModelSelection,
            interactionMode: "default" as const,
            runtimeMode: "full-access" as const,
            branch: null,
            worktreePath: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            latestTurn: null,
            messages: [],
            session: null,
            activities: [],
            proposedPlans: [],
            checkpoints: [],
            deletedAt: null,
          },
        ],
      };

      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: {
            getSnapshot: () => Effect.succeed(snapshot),
            searchThreads: () =>
              Effect.succeed({
                matches: [
                  {
                    threadId: ThreadId.make("thread-1"),
                    projectId: ProjectId.make("project-a"),
                    source: "assistant",
                    snippet: "Search reached the final response.",
                    messageCreatedAt: now,
                  },
                ],
              }),
          },
          orchestrationEngine: {
            dispatch: () => Effect.succeed({ sequence: 7 }),
            readEvents: () => Stream.empty,
          },
          checkpointDiffQuery: {
            getTurnDiff: () =>
              Effect.succeed({
                threadId: ThreadId.make("thread-1"),
                fromTurnCount: 0,
                toTurnCount: 1,
                diff: "turn-diff",
              }),
            getFullThreadDiff: () =>
              Effect.succeed({
                threadId: ThreadId.make("thread-1"),
                fromTurnCount: 0,
                toTurnCount: 1,
                diff: "full-diff",
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const dispatchResult = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
            type: "thread.session.stop",
            commandId: CommandId.make("cmd-1"),
            threadId: ThreadId.make("thread-1"),
            createdAt: now,
          }),
        ),
      );
      assert.equal(dispatchResult.sequence, 7);

      const turnDiffResult = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.getTurnDiff]({
            threadId: ThreadId.make("thread-1"),
            fromTurnCount: 0,
            toTurnCount: 1,
          }),
        ),
      );
      assert.equal(turnDiffResult.diff, "turn-diff");

      const fullDiffResult = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.getFullThreadDiff]({
            threadId: ThreadId.make("thread-1"),
            toTurnCount: 1,
          }),
        ),
      );
      assert.equal(fullDiffResult.diff, "full-diff");

      const searchResult = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.searchThreads]({
            query: "final response",
          }),
        ),
      );
      assert.deepEqual(searchResult.matches, [
        {
          threadId: ThreadId.make("thread-1"),
          projectId: ProjectId.make("project-a"),
          source: "assistant",
          snippet: "Search reached the final response.",
          messageCreatedAt: now,
        },
      ]);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("routes websocket rpc orchestration shell snapshot errors", () =>
    Effect.gen(function* () {
      const projectionError = new PersistenceSqlError({
        operation: "ProjectionSnapshotQuery.getShellSnapshot:test",
        detail: "failed to read projection shell snapshot",
      });
      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: {
            getShellSnapshot: () => Effect.fail(projectionError),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.subscribeShell]({}).pipe(Stream.runCollect),
        ).pipe(Effect.result),
      );

      assertTrue(result._tag === "Failure");
      assertTrue(result.failure._tag === "OrchestrationGetSnapshotError");
      assertTrue(result.failure.cause instanceof Error);
      assert.include(result.failure.cause.message, projectionError.message);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("streams project folder sizes and re-measures the projects asked for", () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-folders");
      const folders: OrchestrationProjectFolders = {
        folders: [
          {
            projectId,
            bytes: 4_096,
            measuredAt: "2026-10-11T19:00:00.000Z",
            measuring: false,
            skippedFolders: ["Library/Containers"],
            unreadableFolders: 1,
            error: null,
          },
        ],
      };
      const refreshed: Array<ReadonlyArray<string>> = [];
      yield* buildAppUnderTest({
        layers: {
          projectFolderUsage: {
            stream: Stream.make(folders),
            refresh: (projectIds) => Effect.sync(() => void refreshed.push(projectIds)),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const first = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          Effect.gen(function* () {
            const head = yield* client[ORCHESTRATION_WS_METHODS.subscribeProjectFolders]({}).pipe(
              Stream.runHead,
            );
            yield* client[ORCHESTRATION_WS_METHODS.measureProjectFolders]({
              projectIds: [projectId],
            });
            return head;
          }),
        ),
      );

      assert.deepEqual(Option.getOrUndefined(first), folders);
      assert.deepEqual(refreshed, [[projectId]]);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("serves a thumbnail for an image asset asked for with thumbnail=1", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const original = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
      const thumbnail = new Uint8Array([255, 216, 255, 9]);
      const requested: Array<string> = [];
      const sizes: Array<number | undefined> = [];
      const config = yield* buildAppUnderTest({
        layers: {
          imageThumbnails: {
            thumbnail: (source, maxPx) =>
              Effect.sync(() => (requested.push(source), sizes.push(maxPx), thumbnail)),
            favicon: () => Effect.succeed(null),
          },
        },
      });
      yield* fileSystem.makeDirectory(config.attachmentsDir, { recursive: true });
      const attachmentPath = path.join(config.attachmentsDir, "thread-shot.png");
      yield* fileSystem.writeFile(attachmentPath, original);

      const wsUrl = yield* getWsServerUrl("/ws");
      const { relativeUrl } = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.assetsCreateUrl]({
            resource: { _tag: "attachment", attachmentId: "thread-shot" },
          }),
        ),
      );
      const thumbnailUrl = new URL(relativeUrl, "http://localhost");
      thumbnailUrl.searchParams.set("thumbnail", "1");

      const small = yield* HttpClient.get(`${thumbnailUrl.pathname}${thumbnailUrl.search}`);
      assert.equal(small.status, 200);
      assert.equal(small.headers["content-type"], "image/jpeg");
      assert.deepEqual(new Uint8Array(yield* small.arrayBuffer), thumbnail);
      assert.deepEqual(requested, [attachmentPath]);

      const full = yield* HttpClient.get(relativeUrl);
      assert.equal(full.status, 200);
      assert.deepEqual(new Uint8Array(yield* full.arrayBuffer), original);
      assert.deepEqual(requested, [attachmentPath]);
      // An attachment never changes under its id, so a browser keeps it, and
      // its small copy, instead of downloading it again each time it is shown.
      assert.equal(full.headers["cache-control"], "private, max-age=3600, immutable");
      assert.equal(small.headers["cache-control"], "private, max-age=3600, immutable");

      // A client that still holds either picture is told so, without the bytes
      // and without resizing again.
      const smallTag = small.headers["etag"] ?? "";
      const fullTag = full.headers["etag"] ?? "";
      assert.notEqual(smallTag, "");
      assert.notEqual(smallTag, fullTag);
      const smallAgain = yield* HttpClient.get(`${thumbnailUrl.pathname}${thumbnailUrl.search}`, {
        headers: { "if-none-match": smallTag },
      });
      assert.equal(smallAgain.status, 304);
      assert.equal((yield* smallAgain.arrayBuffer).byteLength, 0);
      const fullAgain = yield* HttpClient.get(relativeUrl, {
        headers: { "if-none-match": fullTag },
      });
      assert.equal(fullAgain.status, 304);
      assert.deepEqual(requested, [attachmentPath]);
      const changed = yield* HttpClient.get(relativeUrl, {
        headers: { "if-none-match": 'W/"something-else"' },
      });
      assert.equal(changed.status, 200);
      assert.equal(fullAgain.headers["cache-control"], "private, max-age=3600, immutable");

      // A full-width picture asks for a larger copy, tagged apart from the tile.
      const wideUrl = new URL(thumbnailUrl);
      wideUrl.searchParams.set("thumbnail", "1024");
      const wide = yield* HttpClient.get(`${wideUrl.pathname}${wideUrl.search}`);
      assert.equal(wide.status, 200);
      assert.deepEqual(sizes, [320, 1024]);
      assert.notEqual(wide.headers["etag"], smallTag);

      // Asking for the link again gives the same address, so the browser's
      // cached copy is found.
      const again = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.assetsCreateUrl]({
            resource: { _tag: "attachment", attachmentId: "thread-shot" },
          }),
        ),
      );
      assert.equal(again.relativeUrl, relativeUrl);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("serves resized thumbnails with revisioned caching for thread-file raster images", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-thread-file-thumb-",
      });
      const imagePath = path.join(outside, "capture.png");
      const original = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
      const thumbnail = new Uint8Array([255, 216, 255, 224, 9, 8]);
      yield* fileSystem.writeFile(imagePath, original);
      const activityId = EventId.make("activity-thread-file-thumb");
      const requested: Array<readonly [string, number | undefined]> = [];

      yield* buildAppUnderTest({
        layers: {
          imageThumbnails: {
            thumbnail: (source, maxPx) =>
              Effect.sync(() => {
                requested.push([source, maxPx]);
                return thumbnail;
              }),
            favicon: () => Effect.succeed(null),
          },
          projectionSnapshotQuery: {
            getThreadShellById: (threadId) =>
              Effect.succeed(
                threadId === defaultThreadId
                  ? Option.some(makeDefaultOrchestrationThreadShell({ id: defaultThreadId }))
                  : Option.none(),
              ),
            getThreadAssetSource: (threadId, source) =>
              Effect.succeed({
                activity:
                  threadId === defaultThreadId && source.activityId === activityId
                    ? {
                        id: activityId,
                        kind: "tool.completed",
                        tone: "tool",
                        summary: "Saved capture",
                        payload: { itemType: "file_read", input: { file_path: imagePath } },
                        turnId: null,
                        createdAt: "2026-11-01T00:00:00.000Z",
                      }
                    : null,
                message: null,
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const { relativeUrl } = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.assetsCreateUrl]({
            resource: {
              _tag: "thread-file",
              threadId: defaultThreadId,
              path: imagePath,
              sourceActivityId: activityId,
            },
          }),
        ),
      );
      const thumbUrl = new URL(relativeUrl, "http://localhost");
      thumbUrl.searchParams.set("solla_revision", "msg-1");
      thumbUrl.searchParams.set("thumbnail", "1");

      const small = yield* HttpClient.get(`${thumbUrl.pathname}${thumbUrl.search}`);
      assert.equal(small.status, 200);
      assert.equal(small.headers["content-type"], "image/jpeg");
      assert.equal(small.headers["cache-control"], "private, max-age=3600, immutable");
      assert.deepEqual(new Uint8Array(yield* small.arrayBuffer), thumbnail);
      assert.deepEqual(requested, [[yield* fileSystem.realPath(imagePath), 320]]);

      const notModified = yield* HttpClient.get(`${thumbUrl.pathname}${thumbUrl.search}`, {
        headers: { "if-none-match": small.headers["etag"] ?? "" },
      });
      assert.equal(notModified.status, 304);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "honours HTTP byte ranges on static /assets/*.mp4 files for iOS Safari AVFoundation",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const staticDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-static-range-",
        });
        const assetsDir = path.join(staticDir, "assets");
        yield* fileSystem.makeDirectory(assetsDir, { recursive: true });
        const mp4Bytes = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109]);
        yield* fileSystem.writeFile(path.join(assetsDir, "orion-test.mp4"), mp4Bytes);

        yield* buildAppUnderTest({
          config: { staticDir },
        });

        const probe = yield* HttpClient.get("/assets/orion-test.mp4", {
          headers: { range: "bytes=0-1" },
        });
        assert.equal(probe.status, 206);
        assert.equal(probe.headers["accept-ranges"], "bytes");
        assert.equal(probe.headers["content-range"], `bytes 0-1/${mp4Bytes.byteLength}`);
        assert.equal(probe.headers["content-type"], "video/mp4");
        assert.deepEqual(new Uint8Array(yield* probe.arrayBuffer), mp4Bytes.subarray(0, 2));

        const full = yield* HttpClient.get("/assets/orion-test.mp4");
        assert.equal(full.status, 200);
        assert.equal(full.headers["accept-ranges"], "bytes");
        assert.deepEqual(new Uint8Array(yield* full.arrayBuffer), mp4Bytes);

        const badRange = yield* HttpClient.get("/assets/orion-test.mp4", {
          headers: { range: "bytes=999-1000" },
        });
        assert.equal(badRange.status, 416);
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("serves a project favicon cacheably, as its small copy when there is one", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-favicon-" });
      const original = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
      const small = new Uint8Array([137, 80, 78, 71, 9]);
      yield* fileSystem.writeFile(path.join(workspace, "favicon.png"), original);
      let smallCopy: Uint8Array | null = small;
      const unregisteredWorkspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-favicon-unregistered-",
      });
      yield* fileSystem.writeFile(path.join(unregisteredWorkspace, "favicon.png"), original);
      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: registeredWorkspaceProjectionLayer(workspace),
          imageThumbnails: {
            thumbnail: () => Effect.succeed(null),
            favicon: () => Effect.sync(() => smallCopy),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const unauthorizedFaviconError = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.assetsCreateUrl]({
            resource: { _tag: "project-favicon", cwd: unregisteredWorkspace },
          }).pipe(Effect.flip),
        ),
      );
      assert.equal(unauthorizedFaviconError._tag, "AssetProjectFaviconNotFoundError");

      const { relativeUrl } = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.assetsCreateUrl]({
            resource: { _tag: "project-favicon", cwd: workspace },
          }),
        ),
      );

      const copy = yield* HttpClient.get(relativeUrl);
      assert.equal(copy.status, 200);
      assert.equal(copy.headers["content-type"], "image/png");
      // The link names the icon's content, so a browser keeps it rather than
      // downloading it again for every row that shows it.
      assert.equal(copy.headers["cache-control"], "private, max-age=3600, immutable");
      assert.deepEqual(new Uint8Array(yield* copy.arrayBuffer), small);

      smallCopy = null;
      const originalResponse = yield* HttpClient.get(relativeUrl);
      assert.equal(originalResponse.headers["cache-control"], "private, max-age=3600, immutable");
      assert.deepEqual(new Uint8Array(yield* originalResponse.arrayBuffer), original);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("signs only the exact file named by a chat message or file tool", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const outside = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-file-" });
      const namedPath = path.join(outside, "report.html");
      const toolPath = path.join(outside, "Sample.cs");
      const unnamedPath = path.join(outside, "unnamed.html");
      yield* fileSystem.writeFileString(namedPath, "<script>alert(1)</script>");
      yield* fileSystem.writeFileString(toolPath, "public class Sample {}");
      yield* fileSystem.writeFileString(unnamedPath, "secret");
      const activityId = EventId.make("read-sample");
      const searched: Array<ReadonlyArray<string>> = [];
      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: {
            getThreadShellById: (threadId) =>
              Effect.succeed(
                threadId === defaultThreadId
                  ? Option.some(makeDefaultOrchestrationThreadShell({ id: defaultThreadId }))
                  : Option.none(),
              ),
            getThreadAssetSource: (threadId, source) =>
              Effect.succeed({
                activity:
                  threadId === defaultThreadId && source.activityId === activityId
                    ? {
                        id: activityId,
                        kind: "tool.completed",
                        tone: "tool",
                        summary: "Read file",
                        payload: {
                          itemType: "file_read",
                          input: { file_path: toolPath },
                          output: { path: unnamedPath },
                        },
                        turnId: null,
                        createdAt: "2026-11-01T00:00:00.000Z",
                      }
                    : null,
                message: null,
              }),
            listThreadAssistantMessagesMentioning: (_threadId, terms) =>
              Effect.sync(() => {
                searched.push(terms);
                return [
                  {
                    id: MessageId.make("message-named"),
                    role: "assistant",
                    text: `The report is at ${namedPath}.`,
                    turnId: null,
                    streaming: false,
                    createdAt: "2026-11-01T00:00:00.000Z",
                    updatedAt: "2026-11-01T00:00:00.000Z",
                  } satisfies OrchestrationMessage,
                ];
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const createUrl = (threadId: ThreadId, target: string, sourceActivityId?: EventId) =>
        Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[WS_METHODS.assetsCreateUrl]({
              resource: {
                _tag: "thread-file",
                threadId,
                path: target,
                ...(sourceActivityId ? { sourceActivityId } : {}),
              },
            }),
          ),
        );

      const { relativeUrl } = yield* createUrl(defaultThreadId, namedPath);
      assert.deepEqual(searched, [["report.html"]]);
      const response = yield* HttpClient.get(relativeUrl);
      assert.equal(response.status, 200);
      assert.equal(response.headers["content-type"], "text/plain; charset=utf-8");
      assert.equal(response.headers["content-security-policy"], "default-src 'none'; sandbox");
      assert.equal(response.headers["x-content-type-options"], "nosniff");
      assert.equal(yield* response.text, "<script>alert(1)</script>");

      const toolLink = yield* createUrl(defaultThreadId, toolPath, activityId);
      const toolResponse = yield* HttpClient.get(toolLink.relativeUrl);
      assert.equal(toolResponse.status, 200);
      assert.equal(yield* toolResponse.text, "public class Sample {}");
      for (const denied of [
        createUrl(defaultThreadId, toolPath),
        createUrl(defaultThreadId, toolPath, EventId.make("another-tool")),
        createUrl(defaultThreadId, unnamedPath, activityId),
      ]) {
        const refused = yield* Effect.flip(denied);
        assertInclude(String(refused), "AssetThreadFileRefusedError");
      }
      const noThread = yield* Effect.flip(createUrl(ThreadId.make("thread-missing"), namedPath));
      assertInclude(String(noThread), "AssetWorkspaceContextNotFoundError");
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("marks an empty shell catch-up replay as synchronized when requested", () =>
    Effect.gen(function* () {
      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: {
            readEvents: () => Stream.empty,
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const firstItem = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.subscribeShell]({
            afterSequence: 0,
            requestCompletionMarker: true,
          }).pipe(Stream.runHead),
        ),
      );

      assert.deepEqual(Option.getOrThrow(firstItem), { kind: "synchronized" });
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("marks a socket thread snapshot as synchronized when requested", () =>
    Effect.gen(function* () {
      const thread = makeDefaultOrchestrationReadModel().threads[0]!;
      yield* buildAppUnderTest({
        layers: {
          projectionSnapshotQuery: {
            getThreadDetailSnapshot: () =>
              Effect.succeed(Option.some({ snapshotSequence: 1, thread })),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const items = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.subscribeThread]({
            threadId: defaultThreadId,
            requestCompletionMarker: true,
          }).pipe(Stream.take(2), Stream.runCollect),
        ),
      );

      assert.equal(items[0]?.kind, "snapshot");
      assert.deepEqual(items[1], { kind: "synchronized" });
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("coalesces adjacent streaming assistant deltas without crossing a marker", () =>
    Effect.sync(() => {
      const delta = (
        sequence: number,
        text: string,
        createdAt: string,
      ): OrchestrationThreadStreamItem => ({
        kind: "event",
        event: {
          sequence,
          eventId: EventId.make(`event-streaming-delta-${sequence}`),
          aggregateKind: "thread",
          aggregateId: defaultThreadId,
          occurredAt: createdAt,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "thread.message-sent",
          payload: {
            threadId: defaultThreadId,
            messageId: MessageId.make("message-streaming"),
            role: "assistant",
            text,
            turnId: null,
            streaming: true,
            createdAt,
            updatedAt: createdAt,
          },
        },
      });

      const items = coalesceThreadStreamItems([
        delta(2, "one", "2026-01-01T00:00:01.000Z"),
        delta(3, " two", "2026-01-01T00:00:01.010Z"),
        delta(4, " three", "2026-01-01T00:00:01.020Z"),
        { kind: "synchronized" },
        delta(5, "after", "2026-01-01T00:00:01.030Z"),
      ]);

      assert.equal(items.length, 3);
      const merged = items[0];
      assert.equal(merged?.kind, "event");
      if (merged?.kind === "event" && merged.event.type === "thread.message-sent") {
        assert.equal(merged.event.sequence, 4);
        assert.equal(merged.event.payload.text, "one two three");
        assert.equal(merged.event.payload.createdAt, "2026-01-01T00:00:01.000Z");
        assert.equal(merged.event.payload.updatedAt, "2026-01-01T00:00:01.020Z");
      }
      assert.deepEqual(items[1], { kind: "synchronized" });
      assert.equal(items[2]?.kind === "event" ? items[2].event.sequence : null, 5);
    }),
  );

  it.effect("buffers shell events published while the fallback snapshot loads", () =>
    Effect.gen(function* () {
      const liveEvents = yield* PubSub.unbounded<OrchestrationEvent>();
      const deletedEvent = {
        sequence: 2,
        eventId: EventId.make("event-shell-thread-deleted"),
        aggregateKind: "thread",
        aggregateId: defaultThreadId,
        occurredAt: "2026-01-01T00:00:01.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "thread.deleted",
        payload: {
          threadId: defaultThreadId,
          deletedAt: "2026-01-01T00:00:01.000Z",
        },
      } satisfies Extract<OrchestrationEvent, { type: "thread.deleted" }>;

      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: {
            streamDomainEvents: Stream.fromPubSub(liveEvents),
          },
          projectionSnapshotQuery: {
            getShellSnapshot: () =>
              Effect.gen(function* () {
                yield* PubSub.publish(liveEvents, deletedEvent);
                return {
                  snapshotSequence: 1,
                  projects: [],
                  threads: [makeDefaultOrchestrationThreadShell()],
                  updatedAt: "2026-01-01T00:00:00.000Z",
                };
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const items = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.subscribeShell]({
            requestCompletionMarker: true,
          }).pipe(Stream.take(3), Stream.runCollect),
        ),
      ).pipe(Effect.timeout("2 seconds"));

      assert.equal(items[0]?.kind, "snapshot");
      assert.equal(items[1]?.kind, "thread-removed");
      assert.deepEqual(items[2], { kind: "synchronized" });
    }).pipe(Effect.provide(NodeHttpServer.layerTest), TestClock.withLive),
  );

  it.effect("buffers thread events published while the initial snapshot loads", () =>
    Effect.gen(function* () {
      const thread = makeDefaultOrchestrationReadModel().threads[0]!;
      const liveEvents = yield* PubSub.unbounded<OrchestrationEvent>();
      const liveSubscribed = yield* Deferred.make<void>();
      const messageEvent = {
        sequence: 2,
        eventId: EventId.make("event-message"),
        aggregateKind: "thread",
        aggregateId: defaultThreadId,
        occurredAt: "2026-01-01T00:00:01.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "thread.message-sent",
        payload: {
          threadId: defaultThreadId,
          messageId: MessageId.make("message-1"),
          role: "user",
          text: "First message",
          turnId: null,
          streaming: false,
          createdAt: "2026-01-01T00:00:01.000Z",
          updatedAt: "2026-01-01T00:00:01.000Z",
        },
      } satisfies Extract<OrchestrationEvent, { type: "thread.message-sent" }>;

      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: {
            streamDomainEvents: Stream.unwrap(
              Effect.gen(function* () {
                const sub = yield* PubSub.subscribe(liveEvents);
                yield* Deferred.succeed(liveSubscribed, undefined);
                return Stream.fromSubscription(sub);
              }),
            ),
          },
          projectionSnapshotQuery: {
            getThreadDetailSnapshot: () =>
              Effect.gen(function* () {
                yield* Deferred.await(liveSubscribed);
                yield* PubSub.publish(liveEvents, messageEvent);
                return Option.some({ snapshotSequence: 1, thread });
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const items = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.subscribeThread]({
            threadId: defaultThreadId,
          }).pipe(Stream.take(2), Stream.runCollect),
        ),
      ).pipe(Effect.timeout("2 seconds"));

      assert.equal(items[0]?.kind, "snapshot");
      assert.equal(items[1]?.kind, "event");
      assert.equal(items[1]?.kind === "event" ? items[1].event.sequence : null, 2);
    }).pipe(Effect.provide(NodeHttpServer.layerTest), TestClock.withLive),
  );

  it.effect("subscribeThread replays incrementally despite a large global gap", () =>
    Effect.gen(function* () {
      let getThreadDetailSnapshotCalls = 0;
      let globalReadEventsCalls = 0;
      let readThreadAfterSequence: number | undefined;
      let readThreadLimit: number | undefined;
      let readThreadThroughSequence: number | undefined;
      const thread = makeDefaultOrchestrationReadModel().threads[0]!;
      const now = "2026-01-01T00:00:00.000Z";
      const threadMessageEvent = {
        sequence: 6,
        eventId: EventId.make("event-thread-scoped-replay"),
        aggregateKind: "thread",
        aggregateId: defaultThreadId,
        occurredAt: now,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "thread.message-sent",
        payload: {
          threadId: defaultThreadId,
          messageId: MessageId.make("message-thread-scoped"),
          role: "user",
          text: "Only this thread's event",
          turnId: null,
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      } satisfies Extract<OrchestrationEvent, { type: "thread.message-sent" }>;

      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: {
            // The GLOBAL head is millions of events ahead of the client's
            // cursor, but this thread itself has only one new event. The
            // resume must now scope to the thread and replay incrementally
            // rather than fall through to a full snapshot.
            latestSequence: Effect.succeed(2_000_000),
            readEvents: () =>
              Stream.sync(() => {
                globalReadEventsCalls += 1;
                return {} as OrchestrationEvent;
              }),
            readThreadEvents: (_threadId, afterSequence, limit, throughSequence) => {
              readThreadThroughSequence = throughSequence;
              readThreadAfterSequence = afterSequence;
              readThreadLimit = limit;
              return Stream.make(threadMessageEvent);
            },
          },
          projectionSnapshotQuery: {
            getThreadDetailSnapshot: () =>
              Effect.sync(() => {
                getThreadDetailSnapshotCalls += 1;
                return Option.some({ snapshotSequence: 2_000_000, thread });
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const items = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.subscribeThread]({
            threadId: defaultThreadId,
            afterSequence: 5,
            requestCompletionMarker: true,
          }).pipe(Stream.take(2), Stream.runCollect),
        ),
      );

      const [first, second] = Array.from(items);
      // Incremental replay: the thread's single event, then synchronized.
      assert.equal(first?.kind, "event");
      assert.equal(first?.kind === "event" ? first.event.sequence : null, 6);
      assert.equal(second?.kind, "synchronized");
      // No full snapshot despite the huge global gap, and the global range
      // scan is never touched.
      assert.equal(getThreadDetailSnapshotCalls, 0);
      assert.equal(globalReadEventsCalls, 0);
      // The thread-scoped read starts at the client's cursor and is bounded by
      // the overflow cap (cap + 1 to detect "too many").
      assert.equal(readThreadAfterSequence, 5);
      assert.equal(readThreadLimit, THREAD_RESUME_MAX_EVENTS + 1);
      assert.equal(readThreadThroughSequence, 2_000_000);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "subscribeThread falls back to a snapshot when the thread has too many new events",
    () =>
      Effect.gen(function* () {
        let getThreadDetailSnapshotCalls = 0;
        const thread = makeDefaultOrchestrationReadModel().threads[0]!;
        // The thread itself has more than the cap of new events after the cursor:
        // a fresh snapshot is cheaper than replaying them one at a time.
        const overflowEvents = Array.from(
          { length: THREAD_RESUME_MAX_EVENTS + 1 },
          () => ({}) as OrchestrationEvent,
        );

        yield* buildAppUnderTest({
          layers: {
            orchestrationEngine: {
              latestSequence: Effect.succeed(2_000_000),
              readThreadEvents: () => Stream.fromIterable(overflowEvents),
            },
            projectionSnapshotQuery: {
              getThreadDetailSnapshot: () =>
                Effect.sync(() => {
                  getThreadDetailSnapshotCalls += 1;
                  return Option.some({ snapshotSequence: 2_000_000, thread });
                }),
            },
          },
        });

        const wsUrl = yield* getWsServerUrl("/ws");
        const items = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[ORCHESTRATION_WS_METHODS.subscribeThread]({
              threadId: defaultThreadId,
              afterSequence: 5,
              requestCompletionMarker: true,
            }).pipe(Stream.take(2), Stream.runCollect),
          ),
        );

        const [first, second] = Array.from(items);
        assert.equal(first?.kind, "snapshot");
        if (first?.kind === "snapshot") {
          assert.equal(first.snapshot.thread.id, defaultThreadId);
        }
        assert.equal(second?.kind, "synchronized");
        assert.equal(getThreadDetailSnapshotCalls, 1);
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("subscribeThread replaces a cursor ahead of the authoritative head", () =>
    Effect.gen(function* () {
      let readThreadEventsCalls = 0;
      const thread = makeDefaultOrchestrationReadModel().threads[0]!;

      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: {
            latestSequence: Effect.succeed(5),
            readThreadEvents: () =>
              Stream.sync(() => {
                readThreadEventsCalls += 1;
                return {} as OrchestrationEvent;
              }),
          },
          projectionSnapshotQuery: {
            getThreadDetailSnapshot: () =>
              Effect.succeed(Option.some({ snapshotSequence: 5, thread })),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const first = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.subscribeThread]({
            threadId: defaultThreadId,
            afterSequence: 10,
          }).pipe(Stream.runHead),
        ),
      );

      assert.equal(Option.getOrThrow(first).kind, "snapshot");
      // Cursor ahead of the head: no catch-up read is attempted at all.
      assert.equal(readThreadEventsCalls, 0);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("subscribeThread replays 256 events then continues live", () =>
    Effect.gen(function* () {
      let replayThreadId: ThreadId | undefined;
      let replayAfterSequence: number | undefined;
      let replayLimit: number | undefined;
      let replayThroughSequence: number | undefined;
      let snapshotCalls = 0;
      const nextLiveEvent = yield* Deferred.make<OrchestrationEvent>();
      const now = "2026-01-01T00:00:00.000Z";
      const messageEvent = {
        sequence: 3,
        eventId: EventId.make("event-replay-message"),
        aggregateKind: "thread",
        aggregateId: defaultThreadId,
        occurredAt: now,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "thread.message-sent",
        payload: {
          threadId: defaultThreadId,
          messageId: MessageId.make("message-replay"),
          role: "user",
          text: "Replayed message",
          turnId: null,
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      } satisfies Extract<OrchestrationEvent, { type: "thread.message-sent" }>;

      const replayEvents = Array.from({ length: 256 }, (_, index) => ({
        ...messageEvent,
        sequence: index + 1,
        eventId: EventId.make(`event-replay-${index}`),
        payload: {
          ...messageEvent.payload,
          messageId: MessageId.make(`message-replay-${index}`),
        },
      }));

      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: {
            latestSequence: Effect.succeed(256),
            streamDomainEvents: Stream.fromEffect(Deferred.await(nextLiveEvent)),
            readThreadEvents: (threadId, afterSequence, limit, throughSequence) => {
              replayThroughSequence = throughSequence;
              replayThreadId = threadId;
              replayAfterSequence = afterSequence;
              replayLimit = limit;
              return Stream.fromEffect(
                Deferred.succeed(nextLiveEvent, { ...messageEvent, sequence: 257 }),
              ).pipe(Stream.flatMap(() => Stream.fromIterable(replayEvents)));
            },
          },
          projectionSnapshotQuery: {
            getThreadDetailSnapshot: () =>
              Effect.sync(() => {
                snapshotCalls += 1;
                return Option.none();
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const items = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.subscribeThread]({
            threadId: defaultThreadId,
            afterSequence: 0,
            requestCompletionMarker: true,
          }).pipe(Stream.take(258), Stream.runCollect),
        ),
      );

      assert.equal(snapshotCalls, 0);
      assert.deepEqual(
        Array.from(items).flatMap((item) => (item.kind === "event" ? [item.event.sequence] : [])),
        [...replayEvents.map((event) => event.sequence), 257],
      );
      assert.equal(Array.from(items).filter((item) => item.kind === "synchronized").length, 1);
      // The read is scoped to this thread, starts at the client's cursor, and
      // is bounded by the overflow cap (not Number.MAX_SAFE_INTEGER).
      assert.equal(replayThreadId, defaultThreadId);
      assert.equal(replayAfterSequence, 0);
      assert.equal(replayLimit, 257);
      assert.equal(replayThroughSequence, 256);
    }).pipe(Effect.provide(NodeHttpServer.layerTest), TestClock.withLive),
  );

  it.effect("subscribeShell sends a fresh snapshot instead of replaying a large gap", () =>
    Effect.gen(function* () {
      let readEventsCalls = 0;
      const snapshotThreadId = ThreadId.make("thread-from-snapshot");
      const now = "2026-01-01T00:00:00.000Z";

      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: {
            // Head is far ahead of the client's afterSequence (gap > 1000).
            latestSequence: Effect.succeed(100_000),
            readEvents: () =>
              Stream.sync(() => {
                readEventsCalls += 1;
                return {
                  sequence: 1,
                  eventId: EventId.make("event-should-not-be-read"),
                  aggregateKind: "thread",
                  aggregateId: snapshotThreadId,
                  occurredAt: now,
                  commandId: null,
                  causationEventId: null,
                  correlationId: null,
                  metadata: {},
                  type: "thread.created",
                  payload: {} as never,
                } satisfies OrchestrationEvent;
              }),
          },
          projectionSnapshotQuery: {
            getShellSnapshot: () =>
              Effect.succeed({
                snapshotSequence: 100_000,
                projects: [],
                threads: [makeDefaultOrchestrationThreadShell({ id: snapshotThreadId })],
                updatedAt: now,
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const items = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.subscribeShell]({
            afterSequence: 5,
            requestCompletionMarker: true,
          }).pipe(Stream.take(2), Stream.runCollect),
        ),
      );

      const [first, second] = Array.from(items);
      // Large gap => fresh snapshot, and the unbounded replay is never started.
      assert.equal(first?.kind, "snapshot");
      if (first?.kind === "snapshot") {
        assert.equal(first.snapshot.threads[0]?.id, snapshotThreadId);
      }
      assert.equal(second?.kind, "synchronized");
      assert.equal(readEventsCalls, 0);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("subscribeShell replaces a cursor ahead of the authoritative head", () =>
    Effect.gen(function* () {
      let readEventsCalls = 0;

      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: {
            latestSequence: Effect.succeed(5),
            readEvents: () =>
              Stream.sync(() => {
                readEventsCalls += 1;
                return {} as OrchestrationEvent;
              }),
          },
          projectionSnapshotQuery: {
            getShellSnapshot: () =>
              Effect.succeed({
                snapshotSequence: 5,
                projects: [],
                threads: [],
                updatedAt: "2026-01-01T00:00:00.000Z",
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const first = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.subscribeShell]({ afterSequence: 10 }).pipe(
            Stream.runHead,
          ),
        ),
      );

      assert.equal(Option.getOrThrow(first).kind, "snapshot");
      assert.equal(readEventsCalls, 0);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("subscribeShell coalesces a per-thread burst without stalling other threads", () =>
    Effect.gen(function* () {
      const busyThreadId = ThreadId.make("thread-busy");
      const newThreadId = ThreadId.make("thread-new");
      const now = "2026-01-01T00:00:00.000Z";
      const shellFetches: Array<string> = [];
      let replayLimit: number | undefined;

      const messageEvent = (sequence: number): OrchestrationEvent =>
        ({
          sequence,
          eventId: EventId.make(`event-${sequence}`),
          aggregateKind: "thread",
          aggregateId: busyThreadId,
          occurredAt: now,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "thread.message-sent",
          payload: {} as never,
        }) satisfies OrchestrationEvent;

      const createdEvent: OrchestrationEvent = {
        sequence: 50,
        eventId: EventId.make("event-created"),
        aggregateKind: "thread",
        aggregateId: newThreadId,
        occurredAt: now,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "thread.created",
        payload: {} as never,
      };

      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: {
            latestSequence: Effect.succeed(50),
            // A burst of message-sent deltas for the busy thread, plus one
            // thread.created for a different thread, all within one batch.
            readEvents: (_afterSequence, limit) => {
              replayLimit = limit;
              return Stream.fromIterable([
                ...Array.from({ length: 20 }, (_unused, index) => messageEvent(index + 1)),
                createdEvent,
              ]);
            },
          },
          projectionSnapshotQuery: {
            getThreadShellById: (threadId) =>
              Effect.sync(() => {
                shellFetches.push(threadId);
                return Option.some(makeDefaultOrchestrationThreadShell({ id: threadId }));
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const items = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.subscribeShell]({
            afterSequence: 0,
            requestCompletionMarker: true,
          }).pipe(Stream.take(3), Stream.runCollect),
        ),
      );

      const collected = Array.from(items);
      const upsertedIds = collected.flatMap((item) =>
        item.kind === "thread-upserted" ? [item.thread.id] : [],
      );
      // Both threads surface, and the busy thread's 20-event burst collapses to
      // a single shell refetch (not 20). The new thread is not stuck behind it.
      assert.include(upsertedIds, busyThreadId);
      assert.include(upsertedIds, newThreadId);
      assert.equal(collected[2]?.kind, "synchronized");
      assert.equal(shellFetches.filter((id) => id === busyThreadId).length, 1);
      assert.equal(replayLimit, 50);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("subscribeShell coalesces live bursts after the synchronization marker", () =>
    Effect.gen(function* () {
      const busyThreadId = ThreadId.make("thread-live-busy");
      const newThreadId = ThreadId.make("thread-live-new");
      const now = "2026-01-01T00:00:00.000Z";
      const liveEvents = yield* PubSub.unbounded<OrchestrationEvent>();
      const synchronized = yield* Deferred.make<void>();
      const shellFetches: Array<string> = [];
      const observedLiveThreadIds = new Set<string>();

      const messageEvent = (sequence: number): OrchestrationEvent =>
        ({
          sequence,
          eventId: EventId.make(`event-live-${sequence}`),
          aggregateKind: "thread",
          aggregateId: busyThreadId,
          occurredAt: now,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "thread.message-sent",
          payload: {} as never,
        }) satisfies OrchestrationEvent;

      const createdEvent: OrchestrationEvent = {
        sequence: 50,
        eventId: EventId.make("event-live-created"),
        aggregateKind: "thread",
        aggregateId: newThreadId,
        occurredAt: now,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "thread.created",
        payload: {} as never,
      };

      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: {
            streamDomainEvents: Stream.fromPubSub(liveEvents),
          },
          projectionSnapshotQuery: {
            getThreadShellById: (threadId) =>
              Effect.sync(() => {
                shellFetches.push(threadId);
                return Option.some(makeDefaultOrchestrationThreadShell({ id: threadId }));
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const items = yield* Effect.scoped(
        Effect.gen(function* () {
          const itemsFiber = yield* withWsRpcClient(wsUrl, (client) =>
            client[ORCHESTRATION_WS_METHODS.subscribeShell]({
              requestCompletionMarker: true,
            }).pipe(
              Stream.tap((item) =>
                item.kind === "synchronized"
                  ? Deferred.succeed(synchronized, undefined).pipe(Effect.ignore)
                  : Effect.void,
              ),
              Stream.takeUntil((item) => {
                if (item.kind === "thread-upserted") {
                  observedLiveThreadIds.add(item.thread.id);
                }
                return (
                  observedLiveThreadIds.has(busyThreadId) && observedLiveThreadIds.has(newThreadId)
                );
              }),
              Stream.runCollect,
            ),
          ).pipe(Effect.forkScoped);

          yield* Deferred.await(synchronized);
          for (const event of [
            ...Array.from({ length: 20 }, (_unused, index) => messageEvent(index + 1)),
            createdEvent,
          ]) {
            yield* PubSub.publish(liveEvents, event);
          }

          return yield* Fiber.join(itemsFiber);
        }),
      ).pipe(Effect.timeout("2 seconds"));

      assert.equal(items[0]?.kind, "snapshot");
      assert.equal(items[1]?.kind, "synchronized");
      const liveUpsertedIds = Array.from(items)
        .slice(2)
        .flatMap((item) => (item.kind === "thread-upserted" ? [item.thread.id] : []));
      assert.include(liveUpsertedIds, busyThreadId);
      assert.include(liveUpsertedIds, newThreadId);
      assert.isBelow(shellFetches.filter((id) => id === busyThreadId).length, 20);
    }).pipe(Effect.provide(NodeHttpServer.layerTest), TestClock.withLive),
  );

  // The scheduler resolves obligations without appending anything to the event
  // log, so a resume that ends after its thread's last event has no other way
  // to reach a connected client — the row it left behind read "Auto-resuming"
  // for four hours (2026-08-11).
  it.effect("subscribeShell reports pending work that changed with no event behind it", () =>
    Effect.gen(function* () {
      const resumedThreadId = ThreadId.make("thread-pending-work");
      const pendingWorkSignals = yield* PubSub.unbounded<ThreadId>();
      const synchronized = yield* Deferred.make<void>();

      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: { streamDomainEvents: Stream.empty },
          threadPendingWorkSignal: { changes: Stream.fromPubSub(pendingWorkSignals) },
          projectionSnapshotQuery: {
            // The obligation is already resolved by the time the signal is
            // read, which is exactly the value the client is missing.
            getThreadShellById: (threadId) =>
              Effect.succeed(
                Option.some({
                  ...makeDefaultOrchestrationThreadShell({ id: threadId }),
                  pendingWork: null,
                }),
              ),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const items = yield* Effect.scoped(
        Effect.gen(function* () {
          const itemsFiber = yield* withWsRpcClient(wsUrl, (client) =>
            client[ORCHESTRATION_WS_METHODS.subscribeShell]({
              requestCompletionMarker: true,
              requestPendingWorkUpdates: true,
            }).pipe(
              Stream.tap((item) =>
                item.kind === "synchronized"
                  ? Deferred.succeed(synchronized, undefined).pipe(Effect.ignore)
                  : Effect.void,
              ),
              Stream.takeUntil((item) => item.kind === "thread-pending-work"),
              Stream.runCollect,
            ),
          ).pipe(Effect.forkScoped);

          yield* Deferred.await(synchronized);
          yield* PubSub.publish(pendingWorkSignals, resumedThreadId);

          return yield* Fiber.join(itemsFiber);
        }),
      ).pipe(Effect.timeout("2 seconds"));

      const correction = Array.from(items).at(-1);
      assert.equal(correction?.kind, "thread-pending-work");
      assert.deepEqual(
        correction?.kind === "thread-pending-work"
          ? { threadId: correction.threadId, pendingWork: correction.pendingWork }
          : null,
        { threadId: resumedThreadId, pendingWork: null },
      );
    }).pipe(Effect.provide(NodeHttpServer.layerTest), TestClock.withLive),
  );

  // Older clients decode the stream against a union without this variant, so
  // one arriving unasked would fail their decode outright.
  it.effect("subscribeShell withholds pending-work items from clients that did not ask", () =>
    Effect.gen(function* () {
      const resumedThreadId = ThreadId.make("thread-pending-work-unasked");
      const liveEvents = yield* PubSub.unbounded<OrchestrationEvent>();
      const pendingWorkSignals = yield* PubSub.unbounded<ThreadId>();
      const synchronized = yield* Deferred.make<void>();

      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: { streamDomainEvents: Stream.fromPubSub(liveEvents) },
          threadPendingWorkSignal: { changes: Stream.fromPubSub(pendingWorkSignals) },
          projectionSnapshotQuery: {
            getThreadShellById: (threadId) =>
              Effect.succeed(Option.some(makeDefaultOrchestrationThreadShell({ id: threadId }))),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const items = yield* Effect.scoped(
        Effect.gen(function* () {
          const itemsFiber = yield* withWsRpcClient(wsUrl, (client) =>
            client[ORCHESTRATION_WS_METHODS.subscribeShell]({
              requestCompletionMarker: true,
            }).pipe(
              Stream.tap((item) =>
                item.kind === "synchronized"
                  ? Deferred.succeed(synchronized, undefined).pipe(Effect.ignore)
                  : Effect.void,
              ),
              // The upsert is the fence: it is published after the signal, so
              // receiving it proves the signal was not going to arrive.
              Stream.takeUntil((item) => item.kind === "thread-upserted"),
              Stream.runCollect,
            ),
          ).pipe(Effect.forkScoped);

          yield* Deferred.await(synchronized);
          yield* PubSub.publish(pendingWorkSignals, resumedThreadId);
          yield* PubSub.publish(liveEvents, {
            sequence: 50,
            eventId: EventId.make("event-after-pending-work"),
            aggregateKind: "thread",
            aggregateId: resumedThreadId,
            occurredAt: "2026-01-01T00:00:00.000Z",
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "thread.created",
            payload: {} as never,
          });

          return yield* Fiber.join(itemsFiber);
        }),
      ).pipe(Effect.timeout("2 seconds"));

      assert.isUndefined(Array.from(items).find((item) => item.kind === "thread-pending-work"));
      assert.equal(Array.from(items).at(-1)?.kind, "thread-upserted");
    }).pipe(Effect.provide(NodeHttpServer.layerTest), TestClock.withLive),
  );

  it.effect("subscribeShell coalescing still emits a removal for a deleted thread", () =>
    Effect.gen(function* () {
      const goneThreadId = ThreadId.make("thread-gone");
      const now = "2026-01-01T00:00:00.000Z";

      const makeThreadEvent = (
        sequence: number,
        type: "thread.deleted" | "thread.message-sent",
      ): OrchestrationEvent =>
        ({
          sequence,
          eventId: EventId.make(`event-${sequence}`),
          aggregateKind: "thread",
          aggregateId: goneThreadId,
          occurredAt: now,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type,
          payload: type === "thread.deleted" ? { threadId: goneThreadId, deletedAt: now } : {},
        }) as OrchestrationEvent;

      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: {
            latestSequence: Effect.succeed(2),
            // A thread.deleted followed, within the same coalescing window, by a
            // later refetchable event for the same thread. The later event wins
            // coalescing; its shell refetch returns none (the row is gone), which
            // must still surface a removal rather than be swallowed.
            readEvents: () =>
              Stream.fromIterable([
                makeThreadEvent(1, "thread.deleted"),
                makeThreadEvent(2, "thread.message-sent"),
              ]),
          },
          projectionSnapshotQuery: {
            getThreadShellById: () => Effect.succeed(Option.none()),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const items = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.subscribeShell]({ afterSequence: 0 }).pipe(
            Stream.take(1),
            Stream.runCollect,
          ),
        ),
      );

      const [first] = Array.from(items);
      assert.equal(first?.kind, "thread-removed");
      assert.equal(first?.kind === "thread-removed" ? first.threadId : null, goneThreadId);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("subscribeShell retries a transient shell projection refetch failure", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-transient-refetch");
      const now = "2026-01-01T00:00:00.000Z";
      let attempts = 0;

      const event: OrchestrationEvent = {
        sequence: 1,
        eventId: EventId.make("event-transient-refetch"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: now,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "thread.message-sent",
        payload: {} as never,
      };

      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: {
            latestSequence: Effect.succeed(1),
            readEvents: () => Stream.make(event),
          },
          projectionSnapshotQuery: {
            getThreadShellById: () =>
              Effect.suspend(() => {
                attempts += 1;
                return attempts === 1
                  ? Effect.fail(
                      new PersistenceSqlError({
                        operation: "test.shell-refetch",
                        detail: "transient failure",
                      }),
                    )
                  : Effect.succeed(
                      Option.some(makeDefaultOrchestrationThreadShell({ id: threadId })),
                    );
              }),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const items = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.subscribeShell]({ afterSequence: 0 }).pipe(
            Stream.take(1),
            Stream.runCollect,
          ),
        ),
      );

      const [first] = Array.from(items);
      assert.equal(first?.kind, "thread-upserted");
      assert.equal(first?.kind === "thread-upserted" ? first.thread.id : null, threadId);
      assert.equal(attempts, 2);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("subscribeShell coalescing still removes a project after a trailing update", () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project-gone");
      const now = "2026-01-01T00:00:00.000Z";

      const makeProjectEvent = (
        sequence: number,
        type: "project.deleted" | "project.meta-updated",
      ): OrchestrationEvent =>
        ({
          sequence,
          eventId: EventId.make(`event-project-${sequence}`),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: now,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type,
          payload:
            type === "project.deleted"
              ? { projectId, deletedAt: now }
              : { projectId, title: "Still deleted", updatedAt: now },
        }) as OrchestrationEvent;

      yield* buildAppUnderTest({
        layers: {
          orchestrationEngine: {
            latestSequence: Effect.succeed(2),
            readEvents: () =>
              Stream.fromIterable([
                makeProjectEvent(1, "project.deleted"),
                makeProjectEvent(2, "project.meta-updated"),
              ]),
          },
          projectionSnapshotQuery: {
            getProjectShellById: () => Effect.succeed(Option.none()),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const items = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.subscribeShell]({ afterSequence: 0 }).pipe(
            Stream.take(1),
            Stream.runCollect,
          ),
        ),
      );

      const [first] = Array.from(items);
      assert.equal(first?.kind, "project-removed");
      assert.equal(first?.kind === "project-removed" ? first.projectId : null, projectId);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "archives an active-session thread over websocket by dispatching only thread.archive without shell pre-query, duplicate session stop, or direct terminal close",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-archive");
        const effects: string[] = [];
        const dispatchedCommands: Array<OrchestrationCommand> = [];
        const now = "2026-01-01T00:00:00.000Z";

        yield* buildAppUnderTest({
          layers: {
            terminalManager: {
              close: (input) =>
                Effect.sync(() => {
                  effects.push(`terminal.close:${input.threadId}`);
                }),
            },
            orchestrationEngine: {
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatchedCommands.push(command);
                  effects.push(`dispatch:${command.type}`);
                  return { sequence: dispatchedCommands.length };
                }),
            },
            projectionSnapshotQuery: {
              getThreadShellById: () =>
                Effect.sync(() => {
                  effects.push("query:thread-shell");
                  return Option.some(
                    makeDefaultOrchestrationThreadShell({
                      id: threadId,
                      updatedAt: now,
                      session: {
                        threadId,
                        status: "ready",
                        providerName: "claudeAgent",
                        runtimeMode: "full-access",
                        activeTurnId: null,
                        lastError: null,
                        updatedAt: now,
                      },
                    }),
                  );
                }),
            },
          },
        });

        const wsUrl = yield* getWsServerUrl("/ws");
        const dispatchResult = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
              type: "thread.archive",
              commandId: CommandId.make("cmd-thread-archive"),
              threadId,
            }),
          ),
        );

        assert.equal(dispatchResult.sequence, 1);
        assert.deepEqual(effects, ["dispatch:thread.archive"]);
        assert.deepEqual(
          dispatchedCommands.map((command) => command.type),
          ["thread.archive"],
        );
        const archiveCommand = dispatchedCommands[0];
        if (archiveCommand?.type === "thread.archive") {
          assert.equal(archiveCommand.threadId, threadId);
        }
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "archives threads with no session or a stopped session over websocket without direct terminal close or duplicate session stop",
    () =>
      Effect.gen(function* () {
        const noSessionThreadId = ThreadId.make("thread-archive-no-session");
        const stoppedSessionThreadId = ThreadId.make("thread-archive-stopped-session");
        const effects: string[] = [];
        const dispatchedCommands: Array<OrchestrationCommand> = [];
        const now = "2026-01-01T00:00:00.000Z";

        yield* buildAppUnderTest({
          layers: {
            terminalManager: {
              close: (input) =>
                Effect.sync(() => {
                  effects.push(`terminal.close:${input.threadId}`);
                }),
            },
            orchestrationEngine: {
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatchedCommands.push(command);
                  effects.push(`dispatch:${command.type}`);
                  return { sequence: dispatchedCommands.length };
                }),
            },
            projectionSnapshotQuery: {
              getThreadShellById: (id) =>
                Effect.sync(() => {
                  effects.push(`query:thread-shell:${id}`);
                  return Option.some(
                    makeDefaultOrchestrationThreadShell({
                      id,
                      updatedAt: now,
                      session:
                        id === stoppedSessionThreadId
                          ? {
                              threadId: stoppedSessionThreadId,
                              status: "stopped",
                              providerName: "claudeAgent",
                              runtimeMode: "full-access",
                              activeTurnId: null,
                              lastError: null,
                              updatedAt: now,
                            }
                          : null,
                    }),
                  );
                }),
            },
          },
        });

        const wsUrl = yield* getWsServerUrl("/ws");
        const [firstResult, secondResult] = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            Effect.all([
              client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
                type: "thread.archive",
                commandId: CommandId.make("cmd-thread-archive-no-session"),
                threadId: noSessionThreadId,
              }),
              client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
                type: "thread.archive",
                commandId: CommandId.make("cmd-thread-archive-stopped-session"),
                threadId: stoppedSessionThreadId,
              }),
            ]),
          ),
        );

        assert.equal(firstResult.sequence, 1);
        assert.equal(secondResult.sequence, 2);
        assert.deepEqual(effects, ["dispatch:thread.archive", "dispatch:thread.archive"]);
        assert.deepEqual(
          dispatchedCommands.map((command) => command.type),
          ["thread.archive", "thread.archive"],
        );
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "propagates thread.archive failures over websocket without closing terminals or dispatching session stop",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("thread-archive-failure");
        const effects: string[] = [];
        const dispatchedCommands: Array<OrchestrationCommand> = [];

        yield* buildAppUnderTest({
          layers: {
            terminalManager: {
              close: (input) =>
                Effect.sync(() => {
                  effects.push(`terminal.close:${input.threadId}`);
                }),
            },
            orchestrationEngine: {
              dispatch: (command) => {
                dispatchedCommands.push(command);
                effects.push(`dispatch:${command.type}`);
                return Effect.fail(
                  new OrchestrationListenerCallbackError({
                    listener: "domain-event",
                    detail: "simulated archive failure",
                  }),
                );
              },
            },
            projectionSnapshotQuery: {
              getThreadShellById: () =>
                Effect.sync(() => {
                  effects.push("query:thread-shell");
                  return Option.none();
                }),
            },
          },
        });

        const wsUrl = yield* getWsServerUrl("/ws");
        const error = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
              type: "thread.archive",
              commandId: CommandId.make("cmd-thread-archive-failure"),
              threadId,
            }),
          ),
        ).pipe(Effect.flip);

        assert.include(String(error), "simulated archive failure");
        assert.deepEqual(effects, ["dispatch:thread.archive"]);
        assert.deepEqual(
          dispatchedCommands.map((command) => command.type),
          ["thread.archive"],
        );
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect(
    "bootstraps first-send worktree turns on the server before dispatching turn start",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const projectCwd = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-bootstrap-project-" })
          .pipe(Effect.flatMap((dir) => fs.realPath(dir)));
        const dispatchedCommands: Array<OrchestrationCommand> = [];
        const bootstrapGitOperations: string[] = [];
        const refreshStatus = vi.fn((_: string) =>
          Effect.succeed({
            isRepo: true,
            hasPrimaryRemote: true,
            isDefaultRef: false,
            refName: "t3code/bootstrap-refName",
            hasWorkingTreeChanges: false,
            workingTree: {
              files: [],
              insertions: 0,
              deletions: 0,
            },
            hasUpstream: true,
            aheadCount: 0,
            behindCount: 0,
            pr: null,
          }),
        );
        const fetchRemote = vi.fn(
          (_: Parameters<GitVcsDriver.GitVcsDriver["Service"]["fetchRemote"]>[0]) =>
            Effect.sync(() => {
              bootstrapGitOperations.push("fetch");
            }),
        );
        const fetchedOriginCommit = "0123456789abcdef0123456789abcdef01234567";
        const resolveRemoteTrackingCommit = vi.fn(
          (_: Parameters<GitVcsDriver.GitVcsDriver["Service"]["resolveRemoteTrackingCommit"]>[0]) =>
            Effect.sync(() => {
              bootstrapGitOperations.push("resolve-remote-commit");
              return {
                commitSha: fetchedOriginCommit,
                remoteRefName: "origin/main",
              };
            }),
        );
        const createWorktree = vi.fn(
          (_: Parameters<GitVcsDriver.GitVcsDriver["Service"]["createWorktree"]>[0]) =>
            Effect.sync(() => {
              bootstrapGitOperations.push("create-worktree");
              return {
                worktree: {
                  refName: "t3code/bootstrap-refName",
                  path: "/tmp/bootstrap-worktree",
                },
              };
            }),
        );
        const runForThread = vi.fn(
          (
            _: Parameters<
              ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"]
            >[0],
          ) =>
            Effect.succeed({
              status: "started" as const,
              scriptId: "setup",
              scriptName: "Setup",
              terminalId: "setup-setup",
              cwd: "/tmp/bootstrap-worktree",
            }),
        );

        yield* buildAppUnderTest({
          layers: {
            gitVcsDriver: {
              fetchRemote,
              resolveRemoteTrackingCommit,
              createWorktree,
            },
            vcsStatusBroadcaster: {
              refreshStatus,
            },
            orchestrationEngine: {
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatchedCommands.push(command);
                  return { sequence: dispatchedCommands.length };
                }),
              readEvents: () => Stream.empty,
            },
            projectSetupScriptRunner: {
              runForThread,
            },
            projectionSnapshotQuery: defaultProjectProjectionLayer(projectCwd),
          },
        });

        const createdAt = "2026-01-01T00:00:00.000Z";
        const wsUrl = yield* getWsServerUrl("/ws");
        const response = yield* Effect.scoped(
          withWsRpcClient(wsUrl, (client) =>
            client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
              type: "thread.turn.start",
              commandId: CommandId.make("cmd-bootstrap-turn-start"),
              threadId: ThreadId.make("thread-bootstrap"),
              message: {
                messageId: MessageId.make("msg-bootstrap"),
                role: "user",
                text: "hello",
                attachments: [],
              },
              modelSelection: defaultModelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              bootstrap: {
                createThread: {
                  projectId: defaultProjectId,
                  title: "Bootstrap Thread",
                  modelSelection: defaultModelSelection,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  branch: "main",
                  worktreePath: null,
                  createdAt,
                },
                prepareWorktree: {
                  projectCwd,
                  baseBranch: "main",
                  branch: "t3code/bootstrap-refName",
                  startFromOrigin: true,
                },
                runSetupScript: true,
              },
              createdAt,
            }),
          ),
        );

        assert.equal(response.sequence, 5);
        assert.deepEqual(
          dispatchedCommands.map((command) => command.type),
          [
            "thread.create",
            "thread.meta.update",
            "thread.activity.append",
            "thread.activity.append",
            "thread.turn.start",
          ],
        );
        assert.deepEqual(createWorktree.mock.calls[0]?.[0], {
          cwd: projectCwd,
          refName: fetchedOriginCommit,
          newRefName: "t3code/bootstrap-refName",
          baseRefName: "main",
          path: null,
        });
        assert.deepEqual(fetchRemote.mock.calls[0]?.[0], {
          cwd: projectCwd,
          remoteName: "origin",
        });
        assert.deepEqual(resolveRemoteTrackingCommit.mock.calls[0]?.[0], {
          cwd: projectCwd,
          refName: "main",
          fallbackRemoteName: "origin",
        });
        assert.deepEqual(bootstrapGitOperations, [
          "fetch",
          "resolve-remote-commit",
          "create-worktree",
        ]);
        assert.deepEqual(runForThread.mock.calls[0]?.[0], {
          threadId: ThreadId.make("thread-bootstrap"),
          projectId: defaultProjectId,
          projectCwd,
          worktreePath: "/tmp/bootstrap-worktree",
        });
        assert.deepEqual(refreshStatus.mock.calls[0]?.[0], "/tmp/bootstrap-worktree");

        const setupActivities = dispatchedCommands.filter(
          (command): command is Extract<OrchestrationCommand, { type: "thread.activity.append" }> =>
            command.type === "thread.activity.append",
        );
        assert.deepEqual(
          setupActivities.map((command) => command.activity.kind),
          ["setup-script.requested", "setup-script.started"],
        );
        const finalCommand = dispatchedCommands[4];
        assertTrue(finalCommand?.type === "thread.turn.start");
        if (finalCommand?.type === "thread.turn.start") {
          assert.equal(finalCommand.bootstrap, undefined);
        }
      }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("bootstrap retries reuse an existing thread and honor a persisted receipt", () =>
    Effect.gen(function* () {
      const dispatched: OrchestrationCommand[] = [];
      const threadId = ThreadId.make("existing-outbox-thread");
      const commandId = CommandId.make("existing-outbox-send");
      let acknowledged = false;
      yield* buildAppUnderTest({
        layers: {
          commandReceipts: {
            getByCommandId: () =>
              Effect.succeed(
                acknowledged
                  ? Option.some({
                      commandId,
                      aggregateKind: "thread" as const,
                      aggregateId: threadId,
                      acceptedAt: DateTime.formatIso(TEST_EPOCH),
                      resultSequence: 17,
                      status: "accepted" as const,
                      error: null,
                    })
                  : Option.none(),
              ),
          },
          projectionSnapshotQuery: {
            getThreadShellById: () =>
              Effect.succeed(Option.some(makeDefaultOrchestrationThreadShell({ id: threadId }))),
          },
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                acknowledged = true;
                return { sequence: 17 };
              }),
          },
        },
      });
      const wsUrl = yield* getWsServerUrl("/ws");
      const command = {
        type: "thread.turn.start" as const,
        commandId,
        threadId,
        message: {
          messageId: MessageId.make("existing-outbox-message"),
          role: "user" as const,
          text: "Saved before navigation",
          attachments: [],
        },
        modelSelection: defaultModelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        createdAt: DateTime.formatIso(TEST_EPOCH),
        bootstrap: {
          createThread: {
            projectId: defaultProjectId,
            title: "Saved message",
            modelSelection: defaultModelSelection,
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            branch: null,
            worktreePath: null,
            createdAt: DateTime.formatIso(TEST_EPOCH),
          },
        },
      };
      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          Effect.gen(function* () {
            assert.deepEqual(yield* client[ORCHESTRATION_WS_METHODS.dispatchCommand](command), {
              sequence: 17,
            });
            assert.deepEqual(yield* client[ORCHESTRATION_WS_METHODS.dispatchCommand](command), {
              sequence: 17,
            });
          }),
        ),
      );
      assert.deepEqual(
        dispatched.map((command) => command.type),
        ["thread.turn.start"],
      );
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("records setup-script failures without aborting bootstrap turn start", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const projectCwd = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-bootstrap-project-" })
        .pipe(Effect.flatMap((dir) => fs.realPath(dir)));
      const dispatchedCommands: Array<OrchestrationCommand> = [];
      const createWorktree = vi.fn(
        (_: Parameters<GitVcsDriver.GitVcsDriver["Service"]["createWorktree"]>[0]) =>
          Effect.succeed({
            worktree: {
              refName: "t3code/bootstrap-refName",
              path: "/tmp/bootstrap-worktree",
            },
          }),
      );
      const runForThread = vi.fn(
        (
          input: Parameters<
            ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"]
          >[0],
        ) =>
          Effect.fail(
            new ProjectSetupScriptRunner.ProjectSetupScriptOperationError({
              threadId: input.threadId,
              worktreePath: input.worktreePath,
              operation: "openTerminal",
              cause: { message: "pty unavailable" },
            }),
          ),
      );

      yield* buildAppUnderTest({
        layers: {
          gitVcsDriver: {
            createWorktree,
          },
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                dispatchedCommands.push(command);
                return { sequence: dispatchedCommands.length };
              }),
            readEvents: () => Stream.empty,
          },
          projectSetupScriptRunner: {
            runForThread,
          },
          projectionSnapshotQuery: defaultProjectProjectionLayer(projectCwd),
        },
      });

      const createdAt = "2026-01-01T00:00:00.000Z";
      const wsUrl = yield* getWsServerUrl("/ws");
      const response = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
            type: "thread.turn.start",
            commandId: CommandId.make("cmd-bootstrap-turn-start-setup-failure"),
            threadId: ThreadId.make("thread-bootstrap-setup-failure"),
            message: {
              messageId: MessageId.make("msg-bootstrap-setup-failure"),
              role: "user",
              text: "hello",
              attachments: [],
            },
            modelSelection: defaultModelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            bootstrap: {
              createThread: {
                projectId: defaultProjectId,
                title: "Bootstrap Thread",
                modelSelection: defaultModelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: "main",
                worktreePath: null,
                createdAt,
              },
              prepareWorktree: {
                projectCwd,
                baseBranch: "main",
                branch: "t3code/bootstrap-refName",
              },
              runSetupScript: true,
            },
            createdAt,
          }),
        ),
      );

      assert.equal(response.sequence, 4);
      assert.deepEqual(
        dispatchedCommands.map((command) => command.type),
        ["thread.create", "thread.meta.update", "thread.activity.append", "thread.turn.start"],
      );
      const setupFailureActivity = dispatchedCommands.find(
        (command): command is Extract<OrchestrationCommand, { type: "thread.activity.append" }> =>
          command.type === "thread.activity.append",
      );
      assert.equal(setupFailureActivity?.activity.kind, "setup-script.failed");
      assert.deepEqual(setupFailureActivity?.activity.payload, {
        detail: "pty unavailable",
        worktreePath: "/tmp/bootstrap-worktree",
      });
      assertTrue(dispatchedCommands.every((command) => command.type !== "thread.delete"));
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("does not misattribute setup activity dispatch failures as setup launch failures", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const projectCwd = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-bootstrap-project-" })
        .pipe(Effect.flatMap((dir) => fs.realPath(dir)));
      const dispatchedCommands: Array<OrchestrationCommand> = [];
      const createWorktree = vi.fn(
        (_: Parameters<GitVcsDriver.GitVcsDriver["Service"]["createWorktree"]>[0]) =>
          Effect.succeed({
            worktree: {
              refName: "t3code/bootstrap-refName",
              path: "/tmp/bootstrap-worktree",
            },
          }),
      );
      const runForThread = vi.fn(
        (
          _: Parameters<
            ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"]
          >[0],
        ) =>
          Effect.succeed({
            status: "started" as const,
            scriptId: "setup",
            scriptName: "Setup",
            terminalId: "setup-setup",
            cwd: "/tmp/bootstrap-worktree",
          }),
      );
      let setupActivityAppendAttempt = 0;

      yield* buildAppUnderTest({
        layers: {
          gitVcsDriver: {
            createWorktree,
          },
          orchestrationEngine: {
            dispatch: (command) => {
              if (
                command.type === "thread.activity.append" &&
                command.activity.kind.startsWith("setup-script.")
              ) {
                setupActivityAppendAttempt += 1;
                if (setupActivityAppendAttempt === 2) {
                  return Effect.fail(
                    new OrchestrationListenerCallbackError({
                      listener: "domain-event",
                      detail: "failed to append setup-script.started activity",
                    }),
                  );
                }
              }

              return Effect.sync(() => {
                dispatchedCommands.push(command);
                return { sequence: dispatchedCommands.length };
              });
            },
            readEvents: () => Stream.empty,
          },
          projectSetupScriptRunner: {
            runForThread,
          },
          projectionSnapshotQuery: defaultProjectProjectionLayer(projectCwd),
        },
      });

      const createdAt = "2026-01-01T00:00:00.000Z";
      const wsUrl = yield* getWsServerUrl("/ws");
      const response = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
            type: "thread.turn.start",
            commandId: CommandId.make("cmd-bootstrap-turn-start-setup-activity-failure"),
            threadId: ThreadId.make("thread-bootstrap-setup-activity-failure"),
            message: {
              messageId: MessageId.make("msg-bootstrap-setup-activity-failure"),
              role: "user",
              text: "hello",
              attachments: [],
            },
            modelSelection: defaultModelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            bootstrap: {
              createThread: {
                projectId: defaultProjectId,
                title: "Bootstrap Thread",
                modelSelection: defaultModelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: "main",
                worktreePath: null,
                createdAt,
              },
              prepareWorktree: {
                projectCwd,
                baseBranch: "main",
                branch: "t3code/bootstrap-refName",
              },
              runSetupScript: true,
            },
            createdAt,
          }),
        ),
      );

      assert.equal(response.sequence, 4);
      assert.deepEqual(
        dispatchedCommands.map((command) => command.type),
        ["thread.create", "thread.meta.update", "thread.activity.append", "thread.turn.start"],
      );
      const setupActivities = dispatchedCommands.filter(
        (command): command is Extract<OrchestrationCommand, { type: "thread.activity.append" }> =>
          command.type === "thread.activity.append",
      );
      assert.deepEqual(
        setupActivities.map((command) => command.activity.kind),
        ["setup-script.requested"],
      );
      assertTrue(
        setupActivities.every((command) => command.activity.kind !== "setup-script.failed"),
      );
      assertTrue(dispatchedCommands.every((command) => command.type !== "thread.delete"));
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("cleans up created bootstrap threads when worktree creation defects", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const projectCwd = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-bootstrap-project-" })
        .pipe(Effect.flatMap((dir) => fs.realPath(dir)));
      const dispatchedCommands: Array<OrchestrationCommand> = [];
      const createWorktree = vi.fn(
        (_: Parameters<GitVcsDriver.GitVcsDriver["Service"]["createWorktree"]>[0]) =>
          Effect.die(new Error("worktree exploded")),
      );

      yield* buildAppUnderTest({
        layers: {
          gitVcsDriver: {
            createWorktree,
          },
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                dispatchedCommands.push(command);
                return { sequence: dispatchedCommands.length };
              }),
            readEvents: () => Stream.empty,
          },
          projectionSnapshotQuery: defaultProjectProjectionLayer(projectCwd),
        },
      });

      const createdAt = "2026-01-01T00:00:00.000Z";
      const wsUrl = yield* getWsServerUrl("/ws");
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[ORCHESTRATION_WS_METHODS.dispatchCommand]({
            type: "thread.turn.start",
            commandId: CommandId.make("cmd-bootstrap-turn-start-defect"),
            threadId: ThreadId.make("thread-bootstrap-defect"),
            message: {
              messageId: MessageId.make("msg-bootstrap-defect"),
              role: "user",
              text: "hello",
              attachments: [],
            },
            modelSelection: defaultModelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            bootstrap: {
              createThread: {
                projectId: defaultProjectId,
                title: "Bootstrap Thread",
                modelSelection: defaultModelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: "main",
                worktreePath: null,
                createdAt,
              },
              prepareWorktree: {
                projectCwd,
                baseBranch: "main",
                branch: "t3code/bootstrap-refName",
              },
              runSetupScript: false,
            },
            createdAt,
          }),
        ).pipe(Effect.result),
      );

      assertTrue(result._tag === "Failure");
      assertTrue(result.failure._tag === "OrchestrationDispatchCommandError");
      assert.include(result.failure.message, "worktree exploded");
      assert.deepEqual(
        dispatchedCommands.map((command) => command.type),
        ["thread.create", "thread.delete"],
      );
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("routes websocket rpc terminal methods", () =>
    Effect.gen(function* () {
      const snapshot = {
        threadId: "thread-1",
        terminalId: "default",
        cwd: "/tmp/project",
        worktreePath: null,
        status: "running" as const,
        pid: 1234,
        history: "",
        exitCode: null,
        exitSignal: null,
        label: "Primary",
        updatedAt: "2026-01-01T00:00:00.000Z",
      };

      yield* buildAppUnderTest({
        layers: {
          terminalManager: {
            open: () => Effect.succeed(snapshot),
            write: () => Effect.void,
            resize: () => Effect.void,
            clear: () => Effect.void,
            restart: () => Effect.succeed(snapshot),
            close: () => Effect.void,
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");

      const opened = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.terminalOpen]({
            threadId: "thread-1",
            terminalId: "default",
            cwd: "/tmp/project",
          }),
        ),
      );
      assert.equal(opened.terminalId, "default");

      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.terminalWrite]({
            threadId: "thread-1",
            terminalId: "default",
            data: "echo hi\n",
          }),
        ),
      );

      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.terminalResize]({
            threadId: "thread-1",
            terminalId: "default",
            cols: 120,
            rows: 40,
          }),
        ),
      );

      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.terminalClear]({
            threadId: "thread-1",
            terminalId: "default",
          }),
        ),
      );

      const restarted = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.terminalRestart]({
            threadId: "thread-1",
            terminalId: "default",
            cwd: "/tmp/project",
            cols: 120,
            rows: 40,
          }),
        ),
      );
      assert.equal(restarted.terminalId, "default");

      yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.terminalClose]({
            threadId: "thread-1",
            terminalId: "default",
          }),
        ),
      );
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );

  it.effect("routes websocket rpc terminal.write errors", () =>
    Effect.gen(function* () {
      const terminalError = new TerminalNotRunningError({
        threadId: "thread-1",
        terminalId: "default",
      });
      yield* buildAppUnderTest({
        layers: {
          terminalManager: {
            write: () => Effect.fail(terminalError),
          },
        },
      });

      const wsUrl = yield* getWsServerUrl("/ws");
      const result = yield* Effect.scoped(
        withWsRpcClient(wsUrl, (client) =>
          client[WS_METHODS.terminalWrite]({
            threadId: "thread-1",
            terminalId: "default",
            data: "echo fail\n",
          }),
        ).pipe(Effect.result),
      );

      assertFailure(result, terminalError);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );
});
