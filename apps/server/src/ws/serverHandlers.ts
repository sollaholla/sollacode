import { WebPush } from "../notifications/WebPush.ts";
import { SparkPush } from "../spark/SparkPush.ts";
import {
  projectStorageCleanupCommand,
  projectStorageCleanupRecipients,
  STORAGE_CLEANUP_PROJECT_TITLE,
  STORAGE_CLEANUP_THREAD_TITLE,
  STORAGE_CLEANUP_PROMPT,
} from "../storageCleanup.ts";
import * as NodeOS from "node:os";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import {
  DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL,
  AuthAccessStreamError,
  AuthTerminalOperateScope,
  GitCommandError,
  type AuthAccessStreamEvent,
  type DiscoveredLocalServerList,
  type OrchestrationCommand,
  OrchestrationDispatchCommandError,
  HostRepairStartError,
  StorageCleanupStartError,
  type StorageCleanupAskChatsInput,
  type StorageCleanupStartInput,
  MessageId,
  ProviderAccountSwitchError,
  ProjectId,
  RpcClientId,
  ThreadId,
  type TerminalEventStreamItem,
  type TerminalLayoutStreamItem,
  type TerminalMetadataStreamItem,
  WS_METHODS,
  type ServerConfigStreamProviderStatusesEvent,
  type ServerConfigStreamProviderStatusesPatchEvent,
} from "@t3tools/contracts";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import { HttpClient } from "effect/unstable/http";
import * as ServerConfig from "../config.ts";
import * as Keybindings from "../keybindings.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import { normalizeDispatchCommand } from "../orchestration/Normalizer.ts";
import * as OrchestrationEngine from "../orchestration/Services/OrchestrationEngine.ts";
import * as ProjectionSnapshotQuery from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import * as ProviderMaintenanceRunner from "../provider/providerMaintenanceRunner.ts";
import * as ProviderAccountSwitch from "../provider/providerAccountSwitch.ts";
import * as ServerSelfUpdate from "../service/selfUpdate.ts";
import * as ServerLifecycleEvents from "../serverLifecycleEvents.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { listAllCatalogMcpTools } from "../mcp/McpToolCatalog.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { FollowUpSuggestions } from "../composer/FollowUpSuggestions.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { serverSettingsPatchRequiresTerminalScope } from "../auth/RpcAuthorization.ts";
import * as ProcessDiagnostics from "../diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "../diagnostics/ProcessResourceMonitor.ts";
import * as ByteBoundedResyncBuffer from "../stream/ByteBoundedResyncBuffer.ts";
import * as HostVitalsMonitor from "../hostVitals/HostVitalsMonitor.ts";
import * as AppUpdateService from "../appUpdate/AppUpdateService.ts";
import * as DeviceManager from "../devices/DeviceManager.ts";
import { RelayedEnvironments } from "../relay/RelayedEnvironments.ts";
import { announceUsageReset } from "../provider/usageResetNotice.ts";
import * as DatabaseCompaction from "../persistence/DatabaseCompaction.ts";
import { makeChatHistoryCleanup } from "../persistence/ChatHistoryCleanup.ts";
import {
  diffProviderStatuses,
  rememberProviderStatuses,
  type ProviderStatusMemory,
} from "../provider/providerStatusPatch.ts";
import * as ResourceTelemetry from "../resourceTelemetry/ResourceTelemetry.ts";
import * as TraceDiagnostics from "../diagnostics/TraceDiagnostics.ts";
import { buildHostRepairPrompt, hostRepairWorkspaceName } from "../hostRepair.ts";
import * as SourceControlDiscovery from "../sourceControl/SourceControlDiscovery.ts";
import * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import {
  CONNECT_PROVIDER_REFRESH_MAX_AGE_MS,
  PROVIDER_STATUS_DEBOUNCE_MS,
  TERMINAL_METADATA_STREAM_MAX_BYTES,
  TERMINAL_STREAM_MAX_BYTES,
  TERMINAL_STREAM_MAX_ITEMS,
  nowIso,
  terminalLayoutEventByteSize,
  terminalMetadataEventByteSize,
  terminalResyncRequired,
  terminalStreamEventByteSize,
  toAuthAccessStreamEvent,
} from "./helpers.ts";
import { type ServerWsHandlers, type WsRpcSessionContext } from "./shared.ts";
import { makeWorkspaceAuthorizer } from "./workspaceAuthorization.ts";

export const makeServerRpcHandlers = (
  ctx: WsRpcSessionContext,
  deps: {
    readonly dispatchNormalizedCommand: (
      command: OrchestrationCommand,
    ) => Effect.Effect<{ readonly sequence: number }, OrchestrationDispatchCommandError>;
    readonly providerAccountSwitch: ProviderAccountSwitch.ProviderAccountSwitch["Service"];
    readonly rpcClientIds: Ref.Ref<Set<RpcClientId>>;
  },
) =>
  Effect.gen(function* () {
    const {
      currentSessionId,
      observeRpcEffect,
      observeRpcStream,
      observeRpcStreamEffect,
      randomUUID,
      serverCommandId,
    } = ctx;
    const { dispatchNormalizedCommand, providerAccountSwitch, rpcClientIds } = deps;
    const webPush = yield* WebPush;
    const sparkPush = yield* SparkPush;
    const path = yield* Path.Path;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
    const orchestrationEngine = yield* OrchestrationEngine.OrchestrationEngineService;
    const keybindings = yield* Keybindings.Keybindings;
    const externalLauncher = yield* ExternalLauncher.ExternalLauncher;
    const textGeneration = yield* TextGeneration.TextGeneration;
    const followUpSuggestions = yield* FollowUpSuggestions;
    const previewManager = yield* PreviewManager.PreviewManager;
    const portDiscovery = yield* PortScanner.PortDiscovery;
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    const providerMaintenanceRunner = yield* ProviderMaintenanceRunner.ProviderMaintenanceRunner;
    const serverSelfUpdate = yield* ServerSelfUpdate.ServerSelfUpdate;
    const config = yield* ServerConfig.ServerConfig;
    const lifecycleEvents = yield* ServerLifecycleEvents.ServerLifecycleEvents;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const httpClient = yield* HttpClient.HttpClient;
    const vcsStatusBroadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
    const workspaceAuth = yield* makeWorkspaceAuthorizer;
    const terminalManager = yield* TerminalManager.TerminalManager;
    const automaticGitFetchInterval = serverSettings.getSettings.pipe(
      Effect.map(
        (settings) => resolveServerBackgroundActivitySettings(settings).automaticGitFetchInterval,
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Failed to read automatic Git fetch interval setting", {
          detail: cause.message,
        }).pipe(Effect.as(DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL)),
      ),
    );
    const sourceControlDiscovery = yield* SourceControlDiscovery.SourceControlDiscovery;
    const bootstrapCredentials = yield* PairingGrantStore.PairingGrantStore;
    const sessions = yield* SessionStore.SessionStore;
    const processDiagnostics = yield* ProcessDiagnostics.ProcessDiagnostics;
    const processResourceMonitor = yield* ProcessResourceMonitor.ProcessResourceMonitor;
    const resourceTelemetry = yield* ResourceTelemetry.ResourceTelemetry;
    const hostVitals = yield* HostVitalsMonitor.HostVitalsMonitor;
    const appUpdate = yield* AppUpdateService.AppUpdateService;
    const devices = yield* DeviceManager.DeviceManager;
    const relayedEnvironments = yield* RelayedEnvironments;
    const databaseStorage = yield* DatabaseCompaction.DatabaseStorage;
    const chatHistoryCleanup = yield* makeChatHistoryCleanup(orchestrationEngine.dispatch);

    const loadAuthAccessSnapshot = () =>
      Effect.all({
        pairingLinks: serverAuth.listPairingLinks(),
        clientSessions: serverAuth.listClientSessions(currentSessionId),
      }).pipe(
        Effect.mapError(
          (error) =>
            new AuthAccessStreamError({
              message: error.message,
            }),
        ),
      );

    const startStorageCleanup = Effect.fn("Ws.startStorageCleanup")(
      function* (input: StorageCleanupStartInput) {
        // Resolve the directory and provider on THIS host. Client project lists may
        // contain moved folders or belong to entirely different machines.
        const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
        const workspaceRoot = yield* workspacePaths.normalizeWorkspaceRoot(
          path.join(config.baseDir, "maintenance", "storage-cleanup"),
          { createIfMissing: true },
        );
        const modelSelection = ServerSettings.resolveUtilityAiModelSelection(
          yield* serverSettings.getSettings,
        );
        const createdAt = yield* nowIso;
        const findProject = projectionSnapshotQuery.getActiveProjectByWorkspaceRoot(workspaceRoot);
        const project = yield* findProject;
        let projectId = Option.isSome(project)
          ? project.value.id
          : ProjectId.make(yield* randomUUID);
        if (Option.isNone(project)) {
          const created = yield* dispatchNormalizedCommand({
            type: "project.create",
            commandId: yield* serverCommandId("storage-cleanup-project-create"),
            projectId,
            title: STORAGE_CLEANUP_PROJECT_TITLE,
            workspaceRoot,
            defaultModelSelection: modelSelection,
            createdAt,
          }).pipe(Effect.result);
          if (Result.isFailure(created)) {
            // Another device may have created the same workspace concurrently.
            // Recover only if that project now exists; propagate every other error.
            const concurrentProject = yield* findProject;
            if (Option.isNone(concurrentProject)) return yield* created.failure;
            projectId = concurrentProject.value.id;
          }
        }
        const existingThread = yield* projectionSnapshotQuery.getThreadShellById(input.threadId);
        if (Option.isSome(existingThread) && existingThread.value.projectId !== projectId) {
          return yield* new StorageCleanupStartError({
            detail: "The requested thread belongs to another project.",
          });
        }
        yield* dispatchNormalizedCommand({
          type: "thread.turn.start",
          commandId: input.commandId,
          threadId: input.threadId,
          message: {
            messageId: input.messageId,
            role: "user",
            text: STORAGE_CLEANUP_PROMPT,
            attachments: [],
          },
          modelSelection,
          runtimeMode: "auto",
          interactionMode: "default",
          createdAt,
          bootstrap: {
            createThread: {
              projectId,
              title: STORAGE_CLEANUP_THREAD_TITLE,
              modelSelection,
              runtimeMode: "auto",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdAt,
            },
          },
        });
        return { projectId, threadId: input.threadId };
      },
      Effect.mapError(
        (error) =>
          new StorageCleanupStartError({
            detail: error.message,
          }),
      ),
    );

    const askChatsToCleanStorage = Effect.fn("Ws.askChatsToCleanStorage")(
      function* (input: StorageCleanupAskChatsInput) {
        const snapshot = yield* projectionSnapshotQuery.getShellSnapshot();
        const createdAt = yield* nowIso;
        const { eligible, skipped } = projectStorageCleanupRecipients(snapshot, createdAt);
        let requested = 0;
        for (const thread of eligible) {
          const result = yield* dispatchNormalizedCommand(
            projectStorageCleanupCommand(input.commandId, thread, createdAt),
          ).pipe(Effect.result);
          if (Result.isSuccess(result)) requested++;
        }
        return { requested, skipped, failed: eligible.length - requested };
      },
      Effect.mapError((error) => new StorageCleanupStartError({ detail: error.message })),
    );

    const startHostRepair = Effect.fn("Ws.startHostRepair")(
      function* (input: { readonly sourceThreadId: ThreadId }) {
        const sourceThread = yield* projectionSnapshotQuery
          .getThreadShellById(input.sourceThreadId)
          .pipe(Effect.map(Option.getOrUndefined));
        if (!sourceThread) {
          return yield* new HostRepairStartError({
            detail: `Source thread ${input.sourceThreadId} no longer exists.`,
          });
        }

        const utilityModelSelection = ServerSettings.resolveUtilityAiModelSelection(
          yield* serverSettings.getSettings.pipe(
            Effect.mapError(
              (error) =>
                new HostRepairStartError({
                  detail: `Could not resolve the Utility AI model: ${error.message}`,
                }),
            ),
          ),
        );

        const descriptor = yield* serverEnvironment.getDescriptor;
        const projectTitle = hostRepairWorkspaceName(NodeOS.hostname());
        const workspaceRoot = path.join(NodeOS.homedir(), projectTitle);
        const existingProject = yield* projectionSnapshotQuery
          .getActiveProjectByWorkspaceRoot(workspaceRoot)
          .pipe(Effect.map(Option.getOrUndefined));
        const reusedProject = existingProject !== undefined;
        const projectId = existingProject?.id ?? ProjectId.make(yield* randomUUID);
        const createdAt = yield* nowIso;

        if (!existingProject) {
          const createProject = yield* normalizeDispatchCommand({
            type: "project.create",
            commandId: yield* serverCommandId("host-repair-project-create"),
            projectId,
            title: projectTitle,
            workspaceRoot,
            createWorkspaceRootIfMissing: true,
            defaultModelSelection: utilityModelSelection,
            createdAt,
          });
          yield* dispatchNormalizedCommand(createProject);
        }

        const existingThreadId = yield* projectionSnapshotQuery
          .getFirstActiveThreadIdByProjectId(projectId)
          .pipe(Effect.map(Option.getOrUndefined));
        const reusedThread = existingThreadId !== undefined;
        const threadId = existingThreadId ?? ThreadId.make(yield* randomUUID);

        if (!existingThreadId) {
          const createThread = yield* normalizeDispatchCommand({
            type: "thread.create",
            commandId: yield* serverCommandId("host-repair-thread-create"),
            threadId,
            projectId,
            title: "Fix storage and orphaned workers",
            modelSelection: utilityModelSelection,
            runtimeMode: "approval-required",
            interactionMode: "agent",
            branch: null,
            worktreePath: null,
            createdAt,
          });
          yield* dispatchNormalizedCommand(createThread);
        }

        const startTurn = yield* normalizeDispatchCommand({
          type: "thread.turn.start",
          commandId: yield* serverCommandId("host-repair-turn-start"),
          threadId,
          message: {
            messageId: MessageId.make(yield* randomUUID),
            role: "user",
            text: buildHostRepairPrompt({
              environmentLabel: descriptor.label,
              platform: `${descriptor.platform.os}/${descriptor.platform.arch}`,
              triggeringError: sourceThread.session?.lastError ?? null,
            }),
            attachments: [],
          },
          modelSelection: utilityModelSelection,
          runtimeMode: "approval-required",
          interactionMode: "agent",
          createdAt,
        });
        yield* dispatchNormalizedCommand(startTurn);

        return {
          projectId,
          threadId,
          projectTitle,
          workspaceRoot,
          reusedProject,
          reusedThread,
        };
      },
      Effect.catchCause((cause) =>
        Effect.fail(
          new HostRepairStartError({
            detail: Cause.pretty(cause).split("\n")[0] || "Host repair could not be started.",
            cause: Cause.squash(cause),
          }),
        ),
      ),
    );

    const loadServerConfig = Effect.gen(function* () {
      // Fetched concurrently: none of these reads depend on another, and
      // this handshake gates every thread subscription on connect — the
      // client keeps "Catching up…" on screen until it answers — so each
      // serialized read here was pure added latency on every reconnect.
      // Editor discovery is the slow one (a PATH scan per editor); it is
      // cached process-wide by ExternalLauncher, so only the first connect
      // after startup pays for it at all.
      const [keybindingsConfig, providers, rawSettings, environment, auth] = yield* Effect.all(
        [
          keybindings.loadConfigState,
          providerRegistry.getProviders,
          serverSettings.getSettings,
          serverEnvironment.getDescriptor,
          serverAuth.getDescriptor(),
        ],
        { concurrency: "unbounded" },
      );
      const settings = ServerSettings.redactServerSettingsForClient(rawSettings);

      return {
        environment,
        auth,
        cwd: config.cwd,
        keybindingsConfigPath: config.keybindingsConfigPath,
        keybindings: keybindingsConfig.keybindings,
        issues: keybindingsConfig.issues,
        providers,
        // PATH discovery can take minutes on a cold macOS shell. It is not
        // connection-critical; subscribeServerConfig publishes the result
        // as an incremental update after this handshake has completed.
        availableEditors: [],
        observability: {
          logsDirectoryPath: config.logsDir,
          localTracingEnabled: true,
          ...(config.otlpTracesUrl !== undefined ? { otlpTracesUrl: config.otlpTracesUrl } : {}),
          otlpTracesEnabled: config.otlpTracesUrl !== undefined,
          ...(config.otlpMetricsUrl !== undefined ? { otlpMetricsUrl: config.otlpMetricsUrl } : {}),
          otlpMetricsEnabled: config.otlpMetricsUrl !== undefined,
        },
        settings,
        shellResumeCompletionMarker: true,
        shellPendingWorkUpdates: true,
        threadResumeCompletionMarker: true,
        storageCleanupThreads: true,
        storageCleanupAskChats: true,
        sollaToolMentions: listAllCatalogMcpTools().map(({ category, name, summary }) => ({
          category,
          name,
          summary,
        })),
      };
    });

    const handlers: ServerWsHandlers = {
      [WS_METHODS.serverProbe]: (_input) =>
        observeRpcEffect(WS_METHODS.serverProbe, Effect.succeed({}), {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.serverGetConfig]: (_input) =>
        observeRpcEffect(WS_METHODS.serverGetConfig, loadServerConfig, {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.serverRefreshProviders]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverRefreshProviders,
          (input.instanceId !== undefined
            ? providerRegistry.refreshInstance(input.instanceId)
            : providerRegistry.refresh()
          ).pipe(Effect.map((providers) => ({ providers }))),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverConsumeProviderUsageReset]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverConsumeProviderUsageReset,
          Effect.gen(function* () {
            const outcome = yield* providerRegistry.consumeUsageReset({
              instanceId: input.instanceId,
              idempotencyKey: input.idempotencyKey,
              ...(input.creditId ? { creditId: input.creditId } : {}),
            });
            const providers = yield* providerRegistry.refreshInstance(input.instanceId);
            const provider = providers.find(
              (candidate) => candidate.instanceId === input.instanceId,
            );
            if (outcome === "reset" && provider !== undefined) {
              // Connected computers re-read this account's usage now rather
              // than at their next scheduled read.
              yield* announceUsageReset({
                driver: provider.driver,
                email: provider.auth.email ?? null,
              }).pipe(
                Effect.provideService(HttpClient.HttpClient, httpClient),
                Effect.provideService(RelayedEnvironments, relayedEnvironments),
                Effect.forkDetach,
              );
            }
            return { outcome, providers };
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverStartProviderAccountSwitch]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverStartProviderAccountSwitch,
          providerAccountSwitch.start(input.instanceId),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverGetProviderAccountSwitch]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverGetProviderAccountSwitch,
          providerAccountSwitch.get(input),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverOpenProviderAccountSwitchAuthLink]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverOpenProviderAccountSwitchAuthLink,
          Effect.gen(function* () {
            const state = yield* providerAccountSwitch.get(input);
            if (!state || !state.authUrl) {
              return yield* new ProviderAccountSwitchError({
                instanceId: input.instanceId,
                reason: "The provider login link is not available yet.",
              });
            }
            yield* externalLauncher.launchBrowser(state.authUrl).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAccountSwitchError({
                    instanceId: input.instanceId,
                    reason: "The provider login link could not be opened on the host machine.",
                    cause,
                  }),
              ),
            );
            return state;
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverSubmitProviderAccountSwitchCode]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverSubmitProviderAccountSwitchCode,
          providerAccountSwitch.submitCode(input),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverCancelProviderAccountSwitch]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverCancelProviderAccountSwitch,
          providerAccountSwitch.cancel(input),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverUpdateProvider]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverUpdateProvider,
          providerMaintenanceRunner.updateProvider(input),
          {
            "rpc.aggregate": "server",
          },
        ),
      [WS_METHODS.serverUpdateServer]: (input) =>
        observeRpcEffect(WS_METHODS.serverUpdateServer, serverSelfUpdate.update(input), {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.serverUpsertKeybinding]: (rule) =>
        observeRpcEffect(
          WS_METHODS.serverUpsertKeybinding,
          Effect.gen(function* () {
            const keybindingsConfig = yield* keybindings.upsertKeybindingRule(rule);
            return { keybindings: keybindingsConfig, issues: [] };
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverRemoveKeybinding]: (rule) =>
        observeRpcEffect(
          WS_METHODS.serverRemoveKeybinding,
          Effect.gen(function* () {
            const keybindingsConfig = yield* keybindings.removeKeybindingRule(rule);
            return { keybindings: keybindingsConfig, issues: [] };
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverGetSettings]: (_input) =>
        observeRpcEffect(
          WS_METHODS.serverGetSettings,
          serverSettings.getSettings.pipe(Effect.map(ServerSettings.redactServerSettingsForClient)),
          {
            "rpc.aggregate": "server",
          },
        ),
      [WS_METHODS.serverUpdateSettings]: ({ patch }) =>
        observeRpcEffect(
          WS_METHODS.serverUpdateSettings,
          (serverSettingsPatchRequiresTerminalScope(patch)
            ? ctx.authorizeEffect(AuthTerminalOperateScope, serverSettings.updateSettings(patch))
            : serverSettings.updateSettings(patch)
          ).pipe(Effect.map(ServerSettings.redactServerSettingsForClient)),
          {
            "rpc.aggregate": "server",
          },
        ),
      [WS_METHODS.voiceTranscriptCorrect]: (input) =>
        observeRpcEffect(
          WS_METHODS.voiceTranscriptCorrect,
          textGeneration.correctVoiceTranscript(input),
          { "rpc.aggregate": "voice" },
        ),
      [WS_METHODS.composerFollowUpSuggestion]: (input) =>
        observeRpcEffect(
          WS_METHODS.composerFollowUpSuggestion,
          followUpSuggestions.suggest(input.threadId),
          { "rpc.aggregate": "composer" },
        ),
      [WS_METHODS.serverDiscoverSourceControl]: (_input) =>
        observeRpcEffect(WS_METHODS.serverDiscoverSourceControl, sourceControlDiscovery.discover, {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.serverGetTraceDiagnostics]: (_input) =>
        observeRpcEffect(
          WS_METHODS.serverGetTraceDiagnostics,
          TraceDiagnostics.readTraceDiagnostics({
            traceFilePath: config.serverTracePath,
            maxFiles: config.traceMaxFiles,
          }),
          {
            "rpc.aggregate": "server",
          },
        ),
      [WS_METHODS.serverGetProcessDiagnostics]: (_input) =>
        observeRpcEffect(WS_METHODS.serverGetProcessDiagnostics, processDiagnostics.read, {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.serverGetProcessResourceHistory]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverGetProcessResourceHistory,
          processResourceMonitor.readHistory(input),
          {
            "rpc.aggregate": "server",
          },
        ),
      [WS_METHODS.serverGetResourceTelemetryHistory]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverGetResourceTelemetryHistory,
          resourceTelemetry.readHistory(input),
          {
            "rpc.aggregate": "server",
          },
        ),
      [WS_METHODS.serverRetryResourceTelemetry]: (_input) =>
        observeRpcEffect(WS_METHODS.serverRetryResourceTelemetry, resourceTelemetry.retry, {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.webPushStatus]: (input) =>
        observeRpcEffect(
          WS_METHODS.webPushStatus,
          webPush.status(currentSessionId, input.endpoint),
        ),
      [WS_METHODS.webPushSubscribe]: (input) =>
        observeRpcEffect(WS_METHODS.webPushSubscribe, webPush.subscribe(currentSessionId, input)),
      [WS_METHODS.webPushUnsubscribe]: (input) =>
        observeRpcEffect(
          WS_METHODS.webPushUnsubscribe,
          webPush.unsubscribe(currentSessionId, input.endpoint),
        ),
      [WS_METHODS.sparkStatus]: (_input) =>
        observeRpcEffect(WS_METHODS.sparkStatus, sparkPush.status),
      // Removing a phone also signs it out, so it can't keep reading chats.
      [WS_METHODS.sparkDeviceRemove]: (input) =>
        observeRpcEffect(
          WS_METHODS.sparkDeviceRemove,
          sparkPush.removeDevice(input.id).pipe(
            Effect.tap((sessionId) =>
              sessionId === null
                ? Effect.void
                : serverAuth.revokeSession(sessionId).pipe(Effect.ignoreCause({ log: true })),
            ),
            Effect.andThen(sparkPush.status),
          ),
        ),
      [WS_METHODS.webPushTest]: (input) =>
        observeRpcEffect(WS_METHODS.webPushTest, webPush.test(currentSessionId, input.endpoint)),
      [WS_METHODS.serverStartStorageCleanup]: (input) =>
        observeRpcEffect(WS_METHODS.serverStartStorageCleanup, startStorageCleanup(input), {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.serverAskChatsToCleanStorage]: (input) =>
        observeRpcEffect(WS_METHODS.serverAskChatsToCleanStorage, askChatsToCleanStorage(input), {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.serverGetDatabaseStorage]: (_input) =>
        observeRpcEffect(WS_METHODS.serverGetDatabaseStorage, databaseStorage.status, {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.serverPreviewChatHistoryCleanup]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverPreviewChatHistoryCleanup,
          chatHistoryCleanup.preview(input.days),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverDeleteChatHistory]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverDeleteChatHistory,
          chatHistoryCleanup.remove(input.previewId),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverScheduleDatabaseCompaction]: (_input) =>
        observeRpcEffect(WS_METHODS.serverScheduleDatabaseCompaction, databaseStorage.schedule, {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.serverCancelDatabaseCompaction]: (_input) =>
        observeRpcEffect(WS_METHODS.serverCancelDatabaseCompaction, databaseStorage.cancel, {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.serverStartHostRepair]: (input) =>
        observeRpcEffect(WS_METHODS.serverStartHostRepair, startHostRepair(input), {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.serverSignalProcess]: (input) =>
        observeRpcEffect(WS_METHODS.serverSignalProcess, processDiagnostics.signal(input), {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.serverReportClientActivity]: (input, metadata) =>
        Ref.update(rpcClientIds, (clientIds) => {
          const next = new Set(clientIds);
          next.add(RpcClientId.make(metadata.client.id));
          return next;
        }).pipe(
          Effect.andThen(
            observeRpcEffect(
              WS_METHODS.serverReportClientActivity,
              backgroundPolicy.reportClientActivity(
                currentSessionId,
                RpcClientId.make(metadata.client.id),
                input,
              ),
              { "rpc.aggregate": "server" },
            ),
          ),
        ),
      [WS_METHODS.serverReportHostPowerState]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverReportHostPowerState,
          backgroundPolicy.reportHostPowerState(input),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverGetBackgroundPolicy]: (_input) =>
        observeRpcEffect(WS_METHODS.serverGetBackgroundPolicy, backgroundPolicy.snapshot, {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.subscribePreviewEvents]: (_input) =>
        observeRpcStream(WS_METHODS.subscribePreviewEvents, previewManager.events, {
          "rpc.aggregate": "preview",
        }),
      [WS_METHODS.subscribeDiscoveredLocalServers]: (_input) =>
        observeRpcStream(
          WS_METHODS.subscribeDiscoveredLocalServers,
          Stream.callback<DiscoveredLocalServerList>((queue) =>
            Effect.gen(function* () {
              yield* portDiscovery.retain;
              const initial = yield* portDiscovery.scan();
              const initialScannedAt = DateTime.formatIso(yield* DateTime.now);
              yield* Queue.offer(queue, {
                servers: initial,
                scannedAt: initialScannedAt,
              });
              yield* portDiscovery.subscribe((servers) =>
                Effect.gen(function* () {
                  const scannedAt = DateTime.formatIso(yield* DateTime.now);
                  yield* Queue.offer(queue, { servers, scannedAt });
                }),
              );
            }),
          ),
          { "rpc.aggregate": "preview" },
        ),
      [WS_METHODS.subscribeServerConfig]: (input) =>
        observeRpcStreamEffect(
          WS_METHODS.subscribeServerConfig,
          Effect.gen(function* () {
            // Acquire the settings subscription before reading the initial
            // snapshot. `ServerSettingsService.streamChanges` subscribes
            // lazily when the stream starts, so putting it after the
            // snapshot leaves a gap where a settings write can be lost and
            // the client can remain on stale provider enablement until the
            // next unrelated settings change or reconnect.
            const subscribedSettingsChanges = yield* serverSettings.subscribeChanges;
            const subscribedProviderChanges = yield* providerRegistry.subscribeChanges;
            const keybindingsUpdates = keybindings.streamChanges.pipe(
              Stream.map((event) => ({
                version: 1 as const,
                type: "keybindingsUpdated" as const,
                payload: {
                  keybindings: event.keybindings,
                  issues: event.issues,
                },
              })),
            );
            // What this subscriber was last told, so a patching client is sent
            // only what changed. Seeded from the snapshot below; the stream
            // does not run until that snapshot has been emitted.
            const lastSentProviders = yield* Ref.make<ProviderStatusMemory>(new Map());
            const providerStatuses: Stream.Stream<
              ServerConfigStreamProviderStatusesEvent | ServerConfigStreamProviderStatusesPatchEvent
            > =
              input.acceptsProviderPatches === true
                ? subscribedProviderChanges.pipe(
                    // Debounce first: only the settled list is worth diffing.
                    Stream.debounce(Duration.millis(PROVIDER_STATUS_DEBOUNCE_MS)),
                    Stream.filterMapEffect((providers) =>
                      Ref.modify(
                        lastSentProviders,
                        (
                          previous,
                        ): readonly [
                          Result.Result<ServerConfigStreamProviderStatusesPatchEvent, void>,
                          ProviderStatusMemory,
                        ] => {
                          const payload = diffProviderStatuses(previous, providers);
                          return payload === null
                            ? [Result.failVoid, previous]
                            : [
                                Result.succeed({
                                  version: 1,
                                  type: "providerStatusesPatch",
                                  payload,
                                }),
                                rememberProviderStatuses(providers),
                              ];
                        },
                      ),
                    ),
                  )
                : subscribedProviderChanges.pipe(
                    Stream.map((providers) => ({
                      version: 1 as const,
                      type: "providerStatuses" as const,
                      payload: { providers },
                    })),
                    Stream.debounce(Duration.millis(PROVIDER_STATUS_DEBOUNCE_MS)),
                  );
            const settingsUpdates = subscribedSettingsChanges.pipe(
              Stream.map((settings) => ServerSettings.redactServerSettingsForClient(settings)),
              Stream.map((settings) => ({
                version: 1 as const,
                type: "settingsUpdated" as const,
                payload: { settings },
              })),
            );
            const editorUpdates = Stream.fromEffect(
              externalLauncher.resolveAvailableEditors().pipe(
                Effect.map((availableEditors) => ({
                  version: 1 as const,
                  type: "editorsUpdated" as const,
                  payload: { availableEditors },
                })),
                Effect.catchCause((cause) =>
                  Effect.logWarning("editor discovery failed after server config snapshot", {
                    cause: Cause.pretty(cause),
                  }).pipe(
                    Effect.as({
                      version: 1 as const,
                      type: "editorsUpdated" as const,
                      payload: { availableEditors: [] },
                    }),
                  ),
                ),
              ),
            ).pipe(Stream.filter((event) => event.payload.availableEditors.length > 0));

            // Only checks older than a minute: a client reconnecting in a
            // loop re-probed every provider CLI on each connect, and on a
            // busy host that work delayed pongs enough to drop it again.
            yield* providerRegistry
              .refreshStale(CONNECT_PROVIDER_REFRESH_MAX_AGE_MS)
              .pipe(Effect.ignoreCause({ log: true }), Effect.forkScoped);

            const liveUpdates = Stream.merge(
              editorUpdates,
              Stream.merge(keybindingsUpdates, Stream.merge(providerStatuses, settingsUpdates)),
            );

            const snapshotConfig = yield* loadServerConfig;
            yield* Ref.set(lastSentProviders, rememberProviderStatuses(snapshotConfig.providers));
            return Stream.concat(
              Stream.make({
                version: 1 as const,
                type: "snapshot" as const,
                config: snapshotConfig,
              }),
              liveUpdates,
            );
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.subscribeServerLifecycle]: (_input) =>
        observeRpcStreamEffect(
          WS_METHODS.subscribeServerLifecycle,
          Effect.gen(function* () {
            const snapshot = yield* lifecycleEvents.snapshot;
            const snapshotEvents = Array.from(snapshot.events).toSorted(
              (left, right) => left.sequence - right.sequence,
            );
            const liveEvents = lifecycleEvents.stream.pipe(
              Stream.filter((event) => event.sequence > snapshot.sequence),
            );
            return Stream.concat(Stream.fromIterable(snapshotEvents), liveEvents);
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.subscribeAuthAccess]: (_input) =>
        observeRpcStreamEffect(
          WS_METHODS.subscribeAuthAccess,
          Effect.gen(function* () {
            const initialSnapshot = yield* loadAuthAccessSnapshot();
            const revisionRef = yield* Ref.make(1);
            const accessChanges: Stream.Stream<
              PairingGrantStore.BootstrapCredentialChange | SessionStore.SessionCredentialChange
            > = Stream.merge(bootstrapCredentials.streamChanges, sessions.streamChanges);

            const liveEvents: Stream.Stream<AuthAccessStreamEvent> = accessChanges.pipe(
              Stream.mapEffect((change) =>
                Ref.updateAndGet(revisionRef, (revision) => revision + 1).pipe(
                  Effect.map((revision) =>
                    toAuthAccessStreamEvent(change, revision, currentSessionId),
                  ),
                ),
              ),
            );

            return Stream.concat(
              Stream.make({
                version: 1 as const,
                revision: 1,
                type: "snapshot" as const,
                payload: initialSnapshot,
              }),
              liveEvents,
            );
          }),
          { "rpc.aggregate": "auth" },
        ),
      [WS_METHODS.subscribeBackgroundPolicy]: (_input) =>
        observeRpcStream(
          WS_METHODS.subscribeBackgroundPolicy,
          Stream.unwrap(
            Effect.map(backgroundPolicy.subscribe, ({ latest, changes }) =>
              Stream.concat(Stream.make(latest), changes),
            ),
          ),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.devicesList]: (_input) =>
        observeRpcEffect(WS_METHODS.devicesList, devices.list, { "rpc.aggregate": "devices" }),
      [WS_METHODS.devicesCatalog]: (_input) =>
        observeRpcEffect(WS_METHODS.devicesCatalog, devices.catalog, {
          "rpc.aggregate": "devices",
        }),
      [WS_METHODS.devicesCreate]: (input) =>
        observeRpcEffect(WS_METHODS.devicesCreate, devices.create(input), {
          "rpc.aggregate": "devices",
        }),
      [WS_METHODS.devicesDelete]: (input) =>
        observeRpcEffect(WS_METHODS.devicesDelete, devices.remove(input), {
          "rpc.aggregate": "devices",
        }),
      [WS_METHODS.devicesSetPower]: (input) =>
        observeRpcEffect(WS_METHODS.devicesSetPower, devices.setPower(input), {
          "rpc.aggregate": "devices",
        }),
      [WS_METHODS.devicesView]: (input) =>
        observeRpcEffect(WS_METHODS.devicesView, devices.view(input), {
          "rpc.aggregate": "devices",
        }),
      [WS_METHODS.relayedEnvironmentsPublish]: (input) =>
        observeRpcEffect(
          WS_METHODS.relayedEnvironmentsPublish,
          relayedEnvironments.publish(input.environments),
          { "rpc.aggregate": "relay" },
        ),
      [WS_METHODS.subscribeRelayedEnvironments]: (_input) =>
        observeRpcStream(WS_METHODS.subscribeRelayedEnvironments, relayedEnvironments.list, {
          "rpc.aggregate": "relay",
        }),
      [WS_METHODS.subscribeHostVitals]: (_input) =>
        observeRpcStream(WS_METHODS.subscribeHostVitals, hostVitals.stream, {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.subscribeAppUpdate]: (_input) =>
        observeRpcStream(WS_METHODS.subscribeAppUpdate, appUpdate.stream, {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.appUpdateCommand]: (input) =>
        observeRpcEffect(WS_METHODS.appUpdateCommand, appUpdate.command(input), {
          "rpc.aggregate": "server",
        }),
      [WS_METHODS.subscribeResourceTelemetry]: (_input) =>
        observeRpcStream(
          WS_METHODS.subscribeResourceTelemetry,
          Stream.unwrap(
            Effect.map(resourceTelemetry.subscribe, ({ latest, changes }) =>
              Stream.concat(Stream.make(latest), changes),
            ),
          ),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.subscribeVcsStatus]: (input) =>
        observeRpcStream(
          WS_METHODS.subscribeVcsStatus,
          Stream.unwrap(
            Effect.gen(function* () {
              const check = yield* workspaceAuth.verifyAuthorizedWorkspaceCwd(input.cwd);
              if (!check.authorized) {
                return yield* new GitCommandError({
                  operation: "subscribeVcsStatus",
                  command: "subscribeVcsStatus",
                  cwd: input.cwd,
                  detail: "Workspace directory is not authorized.",
                });
              }
              return vcsStatusBroadcaster.streamStatus(input, {
                automaticRemoteRefreshInterval: automaticGitFetchInterval,
              });
            }),
          ),
          {
            "rpc.aggregate": "vcs",
          },
        ),
      [WS_METHODS.subscribeTerminalEvents]: (_input) =>
        observeRpcStream(
          WS_METHODS.subscribeTerminalEvents,
          Stream.unwrap(
            Effect.gen(function* () {
              const buffer = yield* ByteBoundedResyncBuffer.make<TerminalEventStreamItem>({
                maxBytes: TERMINAL_STREAM_MAX_BYTES,
                maxItems: TERMINAL_STREAM_MAX_ITEMS,
                resyncItem: terminalResyncRequired,
                sizeOf: terminalStreamEventByteSize,
              });
              yield* Effect.acquireRelease(
                terminalManager.subscribe((event) => buffer.offer(event).pipe(Effect.asVoid)),
                (unsubscribe) => Effect.sync(unsubscribe),
              );
              return buffer.stream;
            }),
          ),
          { "rpc.aggregate": "terminal" },
        ),
      [WS_METHODS.subscribeTerminalMetadata]: (_input) =>
        observeRpcStream(
          WS_METHODS.subscribeTerminalMetadata,
          Stream.unwrap(
            Effect.gen(function* () {
              const buffer = yield* ByteBoundedResyncBuffer.make<TerminalMetadataStreamItem>({
                maxBytes: TERMINAL_METADATA_STREAM_MAX_BYTES,
                maxItems: TERMINAL_STREAM_MAX_ITEMS,
                resyncItem: terminalResyncRequired,
                sizeOf: terminalMetadataEventByteSize,
              });
              yield* Effect.acquireRelease(
                terminalManager.subscribeMetadata((event) =>
                  buffer.offer(event).pipe(Effect.asVoid),
                ),
                (unsubscribe) => Effect.sync(unsubscribe),
              );
              return buffer.stream;
            }),
          ),
          { "rpc.aggregate": "terminal" },
        ),
      [WS_METHODS.subscribeTerminalLayouts]: (_input) =>
        observeRpcStream(
          WS_METHODS.subscribeTerminalLayouts,
          Stream.unwrap(
            Effect.gen(function* () {
              const buffer = yield* ByteBoundedResyncBuffer.make<TerminalLayoutStreamItem>({
                maxBytes: TERMINAL_METADATA_STREAM_MAX_BYTES,
                maxItems: TERMINAL_STREAM_MAX_ITEMS,
                resyncItem: terminalResyncRequired,
                sizeOf: terminalLayoutEventByteSize,
              });
              yield* Effect.acquireRelease(
                terminalManager.subscribeLayouts((event) =>
                  buffer.offer(event).pipe(Effect.asVoid),
                ),
                (unsubscribe) => Effect.sync(unsubscribe),
              );
              return buffer.stream;
            }),
          ),
          { "rpc.aggregate": "terminal" },
        ),
    };
    return handlers;
  });
