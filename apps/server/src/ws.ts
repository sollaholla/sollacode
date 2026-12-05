import { WebPush } from "./notifications/WebPush.ts";
import { SparkPush } from "./spark/SparkPush.ts";
import {
  projectStorageCleanupCommand,
  projectStorageCleanupRecipients,
  STORAGE_CLEANUP_PROJECT_TITLE,
  STORAGE_CLEANUP_THREAD_TITLE,
  STORAGE_CLEANUP_PROMPT,
} from "./storageCleanup.ts";
import * as NodeOS from "node:os";
import { replayOrBootstrapTurn } from "./orchestration/bootstrapReplay.ts";
import { toSafeThreadAttachmentSegment } from "./attachmentStore.ts";
import {
  assembleProjectStatistics,
  attachmentBytesByThreadSegment,
} from "./orchestration/projectStatistics.ts";
import { OrchestrationCommandReceiptRepository } from "./persistence/Services/OrchestrationCommandReceipts.ts";
import * as Context from "effect/Context";
import * as Scope from "effect/Scope";
import * as Cause from "effect/Cause";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { createExecutableConfirmations } from "./process/executableFile.ts";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL,
  AuthAccessStreamError,
  AuthOrchestrationOperateScope,
  type AuthAccessStreamEvent,
  type AuthEnvironmentScope,
  AuthSessionId,
  CommandId,
  type DiscoveredLocalServerList,
  EventId,
  type OrchestrationCommand,
  type GitActionProgressEvent,
  type GitManagerServiceError,
  OrchestrationDispatchCommandError,
  type OrchestrationEvent,
  type OrchestrationShellStreamEvent,
  type OrchestrationShellStreamItem,
  type OrchestrationThreadStreamItem,
  HostRepairStartError,
  StorageCleanupStartError,
  type StorageCleanupAskChatsInput,
  type StorageCleanupStartInput,
  MessageId,
  OrchestrationGetFullThreadDiffError,
  OrchestrationGetSnapshotError,
  OrchestrationSearchThreadsError,
  OrchestrationGetProjectStatisticsError,
  OrchestrationGetTurnDiffError,
  ProviderAccountSwitchError,
  ORCHESTRATION_WS_METHODS,
  ProjectId,
  type ProjectEntriesFailure,
  type ProjectFileFailure,
  type ProjectFileOperation,
  ProjectCheckWorkspaceRootError,
  ProjectCreateDirectoryError,
  ProjectDeleteEntryError,
  ProjectFolderRemovalError,
  ProjectListEntriesError,
  ProjectReadFileError,
  ProjectRenameEntryError,
  ProjectSearchContentsError,
  ProjectSearchEntriesError,
  ProjectWriteFileError,
  type FilesystemBrowseFailure,
  FilesystemBrowseError,
  AssetWorkspaceContextNotFoundError,
  AssetWorkspaceContextResolutionError,
  ThreadArtifactNotFoundError,
  ThreadArtifactStorageError,
  RpcClientId,
  EnvironmentAuthorizationError,
  RunExecutableError,
  ThreadId,
  type TerminalAttachStreamItem,
  type TerminalEventStreamItem,
  type TerminalLayoutStreamItem,
  type TerminalMetadataStreamItem,
  type VmAgentStreamItem,
  type VmAgentAttentionStreamItem,
  type VmAgentId,
  VmAgentNotFoundError,
  VmAgentWorkspaceOperationError,
  type VmAgentWorkspaceStreamItem,
  type VmAgentCollaborationWireStreamItem,
  MEDIA_CHANNEL_PATH,
  WS_METHODS,
  WsRpcGroup,
  type ServerConfigStreamProviderStatusesEvent,
  type ServerConfigStreamProviderStatusesPatchEvent,
} from "@t3tools/contracts";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import {
  HttpClient,
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/unstable/http";
import { isAllowedCookieWebSocketOrigin } from "./http.ts";
import { type Rpc, RpcGroup, RpcSerialization, RpcServer } from "effect/unstable/rpc";

import * as CheckpointDiffQuery from "./checkpointing/CheckpointDiffQuery.ts";
import * as ServerConfig from "./config.ts";
import {
  activityAuthorizesExternalFilePath,
  activityAuthorizesExternalImagePath,
  expandHostHomePath,
  messageAuthorizesExternalFilePath,
  messageAuthorizesExternalImagePath,
  threadFileMentionTerms,
} from "./assets/ThreadAssetAuthorization.ts";
import * as Keybindings from "./keybindings.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import {
  projectActivityEvent,
  projectThreadDetailSnapshot,
} from "./orchestration/ActivityPayloadProjection.ts";
import { normalizeDispatchCommand } from "./orchestration/Normalizer.ts";
import * as OrchestrationEngine from "./orchestration/Services/OrchestrationEngine.ts";
import * as ProjectionSnapshotQuery from "./orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ThreadSubscriptionRegistry from "./orchestration/Services/ThreadSubscriptionRegistry.ts";
import * as ThreadPendingWorkSignal from "./persistence/Services/ThreadPendingWorkSignal.ts";
import {
  observeRpcEffect as instrumentRpcEffect,
  observeRpcStream as instrumentRpcStream,
  observeRpcStreamEffect as instrumentRpcStreamEffect,
} from "./observability/RpcInstrumentation.ts";
import * as ProviderRegistry from "./provider/Services/ProviderRegistry.ts";
import * as ProviderMaintenanceRunner from "./provider/providerMaintenanceRunner.ts";
import * as ProviderAccountSwitch from "./provider/providerAccountSwitch.ts";
import * as ServerSelfUpdate from "./service/selfUpdate.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerSettings from "./serverSettings.ts";
import { deleteArchivedThreads } from "./archivedThreadRetention.ts";
import { PausedThreadResumer } from "./orchestration/PausedThreadResumer.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import { listAllCatalogMcpTools } from "./mcp/McpToolCatalog.ts";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as MediaRelay from "./media/MediaRelay.ts";
import { mediaChannelRouteHandler } from "./media/mediaChannelRoute.ts";
import * as RemoteControlBroker from "./remoteControl/RemoteControlBroker.ts";
import * as HostApprovalBroker from "./hostApproval/HostApprovalBroker.ts";
import * as TabAudioRelay from "./preview/TabAudioRelay.ts";
import * as RemoteFrameRelay from "./preview/RemoteFrameRelay.ts";
import * as PreviewMediaBroker from "./preview/PreviewMediaBroker.ts";
import * as VmManager from "./vm/VmManager.ts";
import * as VmAgentWorkspace from "./vm/VmAgentWorkspace.ts";
import { AgentCallLive } from "./vm/AgentCallLive.ts";
import { AgentCalls, sessionDeviceLabel } from "./vm/AgentCalls.ts";
import { replyToAgentCall } from "./vm/AgentCallReply.ts";
import { AgentModeAutoAnswers } from "./agentMode/AgentModeAnswerReactor.ts";
import { AgentMessages } from "./messages/AgentMessages.ts";
import {
  readVmAgentRulesFile,
  resolveVmAgentRulesPath,
  writeVmAgentRulesFile,
} from "./vm/VmAgentRules.ts";
import * as VmAgentTaskScheduler from "./vm/VmAgentTaskScheduler.ts";
import * as VmAgentCollaboration from "./vm/VmAgentCollaboration.ts";
import {
  createAgentThread,
  deleteAgentThread,
  notifyAgentBlockerResolved,
  openAgentBuilderThread,
} from "./vm/agentThread.ts";
import { VmAgentStore } from "./persistence/Services/VmAgents.ts";
import * as TextGeneration from "./textGeneration/TextGeneration.ts";
import { FollowUpSuggestions } from "./composer/FollowUpSuggestions.ts";
import * as PreviewManager from "./preview/Manager.ts";
import { captureRemotePreviewSnapshot } from "./preview/RemotePreviewCapture.ts";
import {
  listRemoteCredentials,
  removeRemoteCredential,
  saveRemoteCredential,
  remoteAccountsLink,
  remoteAccountsSignOut,
  remoteAccountsSnapshot,
  remotePasskeysRemove,
  remotePasskeysSetSite,
  remotePasskeysSnapshot,
} from "./preview/RemoteCredentialVault.ts";
import { dispatchRemotePreviewInput } from "./preview/RemotePreviewInput.ts";
import { issueAssetUrl } from "./assets/AssetAccess.ts";
import * as PortScanner from "./preview/PortScanner.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import { classifyHostPaths } from "./workspace/hostPathExistence.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import * as CodeGitService from "./code/CodeGitService.ts";
import * as CodeLspService from "./code/CodeLspService.ts";
import * as CodeDebugService from "./code/CodeDebugService.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as ReviewService from "./review/ReviewService.ts";
import * as ProjectSetupScriptRunner from "./project/ProjectSetupScriptRunner.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import type { ProjectFaviconResolver } from "./project/ProjectFaviconResolver.ts";
import type { ServerSecretStore } from "./auth/ServerSecretStore.ts";
import { requiredScopeForRpcMethod } from "./auth/RpcAuthorization.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as ByteBoundedResyncBuffer from "./stream/ByteBoundedResyncBuffer.ts";
import * as ProjectionLiveBuffer from "./stream/ProjectionLiveBuffer.ts";
import * as HostVitalsMonitor from "./hostVitals/HostVitalsMonitor.ts";
import * as AppUpdateService from "./appUpdate/AppUpdateService.ts";
import * as DeviceManager from "./devices/DeviceManager.ts";
import { RelayedEnvironments } from "./relay/RelayedEnvironments.ts";
import { announceUsageReset } from "./provider/usageResetNotice.ts";
import * as ProjectFolderRemoval from "./project/ProjectFolderRemoval.ts";
import * as ProjectFolderUsage from "./project/ProjectFolderUsage.ts";
import * as DatabaseCompaction from "./persistence/DatabaseCompaction.ts";
import { makeChatHistoryCleanup } from "./persistence/ChatHistoryCleanup.ts";
import {
  diffProviderStatuses,
  rememberProviderStatuses,
  type ProviderStatusMemory,
} from "./provider/providerStatusPatch.ts";
import * as ResourceTelemetry from "./resourceTelemetry/ResourceTelemetry.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import { buildHostRepairPrompt, hostRepairWorkspaceName } from "./hostRepair.ts";
import { ThreadArtifactService } from "./artifacts/ThreadArtifactService.ts";
import {
  buildArtifactCreateRequestPrompt,
  buildArtifactRevisionRequestPrompt,
} from "./artifacts/artifactRequestPrompts.ts";
import { resolveOwningThreadIdWith } from "./mcp/owningThread.ts";
import * as SourceControlDiscovery from "./sourceControl/SourceControlDiscovery.ts";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import * as AzureDevOpsCli from "./sourceControl/AzureDevOpsCli.ts";
import * as BitbucketApi from "./sourceControl/BitbucketApi.ts";
import * as GitHubCli from "./sourceControl/GitHubCli.ts";
import * as GitLabCli from "./sourceControl/GitLabCli.ts";
import * as SourceControlProviderRegistry from "./sourceControl/SourceControlProviderRegistry.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "./vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "./vcs/VcsProjectConfig.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as PairingGrantStore from "./auth/PairingGrantStore.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import { withSessionLifetime } from "./auth/sessionLifetime.ts";
import { failEnvironmentAuthInvalid, failEnvironmentInternal } from "./auth/http.ts";
const isOrchestrationDispatchCommandError = Schema.is(OrchestrationDispatchCommandError);

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
const EDITOR_DISCOVERY_TIMEOUT = Duration.seconds(5);
const TERMINAL_STREAM_MAX_BYTES = 1024 * 1024;
const TERMINAL_METADATA_STREAM_MAX_BYTES = 2 * 1024 * 1024;
const TERMINAL_STREAM_MAX_ITEMS = 256;
const terminalStreamTextEncoder = new TextEncoder();

const terminalResyncRequired = {
  type: "resync-required" as const,
  reason: "slow-consumer" as const,
};

function terminalSnapshotByteSize(snapshot: { readonly history: string }): number {
  return terminalStreamTextEncoder.encode(snapshot.history).byteLength + 2_048;
}

function terminalStreamEventByteSize(
  event: TerminalAttachStreamItem | TerminalEventStreamItem,
): number {
  switch (event.type) {
    case "snapshot":
    case "restarted":
      return terminalSnapshotByteSize(event.snapshot);
    case "started":
      return terminalSnapshotByteSize(event.snapshot);
    case "output":
      return terminalStreamTextEncoder.encode(event.data).byteLength + 256;
    case "error":
      return terminalStreamTextEncoder.encode(event.message).byteLength + 256;
    case "activity":
      return terminalStreamTextEncoder.encode(event.label).byteLength + 256;
    case "exited":
    case "closed":
    case "cleared":
    case "resync-required":
      return 256;
  }
}

function terminalMetadataEventByteSize(event: TerminalMetadataStreamItem): number {
  const summaryByteSize = (terminal: {
    readonly cwd: string;
    readonly label: string;
    readonly threadId: string;
    readonly terminalId: string;
  }) =>
    terminalStreamTextEncoder.encode(
      `${terminal.threadId}\u0000${terminal.terminalId}\u0000${terminal.cwd}\u0000${terminal.label}`,
    ).byteLength + 512;
  switch (event.type) {
    case "snapshot":
      return event.terminals.reduce((total, terminal) => total + summaryByteSize(terminal), 512);
    case "upsert":
      return summaryByteSize(event.terminal);
    case "remove":
      return (
        terminalStreamTextEncoder.encode(`${event.threadId}\u0000${event.terminalId}`).byteLength +
        256
      );
    case "resync-required":
      return 256;
  }
}

function terminalLayoutEventByteSize(event: TerminalLayoutStreamItem): number {
  switch (event.type) {
    case "snapshot":
      return terminalStreamTextEncoder.encode(JSON.stringify(event.layouts)).byteLength + 512;
    case "layout":
      return terminalStreamTextEncoder.encode(JSON.stringify(event.layout)).byteLength + 256;
    case "resync-required":
      return 256;
  }
}

export const resolveAvailableEditorsForConfig = <A, E, R>(
  discovery: Effect.Effect<ReadonlyArray<A>, E, R>,
) =>
  discovery.pipe(
    Effect.timeoutOption(EDITOR_DISCOVERY_TIMEOUT),
    Effect.map(Option.getOrElse(() => [])),
  );

function unexpectedCompatibilityError(error: never): never {
  throw new Error(`Unhandled compatibility error: ${String(error)}`);
}

/** Preserve the setup runner's broader pre-refactor message normalization. */
function legacySetupFailureDescription(cause: unknown): string {
  if (
    typeof cause === "object" &&
    cause !== null &&
    "message" in cause &&
    typeof cause.message === "string"
  ) {
    return cause.message;
  }
  return String(cause);
}

function projectEntriesFailureContext(error: WorkspaceEntries.WorkspaceEntriesError): {
  readonly failure: ProjectEntriesFailure;
  readonly normalizedCwd?: string;
  readonly timeout?: string;
  readonly detail?: string;
} {
  switch (error._tag) {
    case "WorkspaceRootNotExistsError":
      return {
        failure: "workspace_root_not_found",
        normalizedCwd: error.normalizedWorkspaceRoot,
      };
    case "WorkspaceRootCreateFailedError":
      return {
        failure: "workspace_root_create_failed",
        normalizedCwd: error.normalizedWorkspaceRoot,
      };
    case "WorkspaceRootStatFailedError":
      return {
        failure: "workspace_root_stat_failed",
        normalizedCwd: error.normalizedWorkspaceRoot,
        detail: error.phase,
      };
    case "WorkspaceRootNotDirectoryError":
      return {
        failure: "workspace_root_not_directory",
        normalizedCwd: error.normalizedWorkspaceRoot,
      };
    case "WorkspaceSearchIndexCreateFailed":
      return {
        failure: "search_index_create_failed",
        normalizedCwd: error.cwd,
        detail: error.reason,
      };
    case "WorkspaceSearchIndexScanTimedOut":
      return {
        failure: "search_index_scan_timed_out",
        normalizedCwd: error.cwd,
        timeout: error.timeout,
      };
    case "WorkspaceSearchIndexSearchFailed":
      return {
        failure: "search_index_search_failed",
        normalizedCwd: error.cwd,
        detail: error.reason,
      };
    default:
      return unexpectedCompatibilityError(error);
  }
}

function filesystemBrowseFailureContext(error: WorkspaceEntries.WorkspaceEntriesBrowseError): {
  readonly failure: FilesystemBrowseFailure;
  readonly parentPath?: string;
  readonly platform?: string;
} {
  switch (error._tag) {
    case "WorkspaceEntriesWindowsPathUnsupportedError":
      return { failure: "windows_path_unsupported", platform: error.platform };
    case "WorkspaceEntriesCurrentProjectRequiredError":
      return { failure: "current_project_required" };
    case "WorkspaceEntriesReadDirectoryError":
      return { failure: "read_directory_failed", parentPath: error.parentPath };
    default:
      return unexpectedCompatibilityError(error);
  }
}

function projectFileFailureContext(
  error:
    | WorkspaceFileSystem.WorkspaceFileSystemError
    | WorkspacePaths.WorkspacePathOutsideRootError,
): {
  readonly failure: ProjectFileFailure;
  readonly resolvedPath?: string;
  readonly resolvedWorkspaceRoot?: string;
  readonly operation?: ProjectFileOperation;
  readonly operationPath?: string;
  readonly diskMtimeMs?: number;
} {
  switch (error._tag) {
    case "WorkspacePathOutsideRootError":
      return { failure: "workspace_path_outside_root" };
    case "WorkspaceFileSystemOperationError":
      return {
        failure: "operation_failed",
        resolvedPath: error.resolvedPath,
        operation: error.operation,
        operationPath: error.operationPath,
      };
    case "WorkspaceFilePathEscapeError":
      return {
        failure: "resolved_path_outside_root",
        resolvedPath: error.resolvedPath,
        resolvedWorkspaceRoot: error.resolvedWorkspaceRoot,
      };
    case "WorkspacePathNotFileError":
      return { failure: "path_not_file", resolvedPath: error.resolvedPath };
    case "WorkspaceBinaryFileError":
      return { failure: "binary_file", resolvedPath: error.resolvedPath };
    case "WorkspaceFileConflictError":
      return {
        failure: "file_conflict",
        resolvedPath: error.resolvedPath,
        ...(error.diskMtimeMs !== undefined ? { diskMtimeMs: error.diskMtimeMs } : {}),
      };
    case "WorkspaceProtectedPathError":
      return { failure: "protected_path" };
    case "WorkspaceTargetExistsError":
      return { failure: "target_exists", resolvedPath: error.resolvedPath };
    case "WorkspaceEntryNotFoundError":
      return { failure: "not_found", resolvedPath: error.resolvedPath };
    case "WorkspaceDirectoryNotEmptyError":
      return { failure: "directory_not_empty", resolvedPath: error.resolvedPath };
    default:
      return unexpectedCompatibilityError(error);
  }
}

function projectSetupScriptCompatibilityDetail(
  error: ProjectSetupScriptRunner.ProjectSetupScriptRunnerError,
): string {
  switch (error._tag) {
    case "ProjectSetupScriptOperationError":
      return legacySetupFailureDescription(error.cause);
    case "ProjectSetupScriptProjectNotFoundError":
      return "Project was not found for setup script execution.";
    default:
      return unexpectedCompatibilityError(error);
  }
}

function isThreadDetailEvent(event: OrchestrationEvent): event is Extract<
  OrchestrationEvent,
  {
    type:
      | "thread.message-sent"
      | "thread.proposed-plan-upserted"
      | "thread.activity-appended"
      | "thread.turn-diff-completed"
      | "thread.reverted"
      | "thread.session-set";
  }
> {
  return (
    event.type === "thread.message-sent" ||
    event.type === "thread.proposed-plan-upserted" ||
    event.type === "thread.activity-appended" ||
    event.type === "thread.turn-diff-completed" ||
    event.type === "thread.reverted" ||
    event.type === "thread.session-set"
  );
}

const PROVIDER_STATUS_DEBOUNCE_MS = 200;
const CONNECT_PROVIDER_REFRESH_MAX_AGE_MS = 60_000;

// When a resuming client's cursor is more than this many events behind the
// current head, skip the per-event catch-up replay and send a fresh shell
// snapshot instead. Replaying each intervening event costs a shell refetch;
// past this gap a single O(active-threads) snapshot is cheaper and bounded.
// Matches the event store's default page size (DEFAULT_READ_FROM_SEQUENCE_LIMIT).
const SHELL_RESUME_MAX_GAP = 1_000;

// Thread resume replays only THIS thread's events (via the per-stream index),
// so the bound is the number of *thread* events after the client's cursor, not
// the global sequence gap. A large global drift no longer matters: an idle
// thread replays ~0 events even when the global head has advanced by millions.
// Only when this one thread has itself produced more than this many new events
// is a fresh snapshot cheaper than an incremental replay. Reading one past the
// cap lets us detect the overflow before committing to a replay.
export const THREAD_RESUME_MAX_EVENTS = 256;

const THREAD_DETAIL_COALESCE_WINDOW = Duration.millis(50);
const THREAD_DETAIL_COALESCE_MAX_CHUNK = 512;

/**
 * Combine only adjacent chunks for the same streaming assistant message.
 * Keeping the last event's sequence preserves the stream cursor while the
 * first chunk's creation time preserves the message identity clients render.
 * Any lifecycle/activity/marker item is an ordering barrier.
 */
export function coalesceThreadStreamItems(
  items: ReadonlyArray<OrchestrationThreadStreamItem>,
): ReadonlyArray<OrchestrationThreadStreamItem> {
  const output: Array<OrchestrationThreadStreamItem> = [];

  for (const item of items) {
    const previous = output.at(-1);
    if (
      previous?.kind === "event" &&
      item.kind === "event" &&
      previous.event.type === "thread.message-sent" &&
      item.event.type === "thread.message-sent" &&
      previous.event.payload.role === "assistant" &&
      item.event.payload.role === "assistant" &&
      previous.event.payload.streaming &&
      item.event.payload.streaming &&
      previous.event.payload.threadId === item.event.payload.threadId &&
      previous.event.payload.messageId === item.event.payload.messageId
    ) {
      output[output.length - 1] = {
        kind: "event",
        event: {
          ...item.event,
          payload: {
            ...previous.event.payload,
            ...item.event.payload,
            text: previous.event.payload.text + item.event.payload.text,
            createdAt: previous.event.payload.createdAt,
          },
        },
      };
      continue;
    }

    output.push(item);
  }

  return output;
}

const coalesceThreadStream = <E, R>(
  stream: Stream.Stream<OrchestrationThreadStreamItem, E, R>,
): Stream.Stream<OrchestrationThreadStreamItem, E, R> =>
  stream.pipe(
    Stream.groupedWithin(THREAD_DETAIL_COALESCE_MAX_CHUNK, THREAD_DETAIL_COALESCE_WINDOW),
    Stream.map(coalesceThreadStreamItems),
    Stream.flatMap((items) => Stream.fromIterable(items)),
  );

function toAuthAccessStreamEvent(
  change: PairingGrantStore.BootstrapCredentialChange | SessionStore.SessionCredentialChange,
  revision: number,
  currentSessionId: AuthSessionId,
): AuthAccessStreamEvent {
  switch (change.type) {
    case "pairingLinkUpserted":
      return {
        version: 1,
        revision,
        type: "pairingLinkUpserted",
        payload: change.pairingLink,
      };
    case "pairingLinkRemoved":
      return {
        version: 1,
        revision,
        type: "pairingLinkRemoved",
        payload: { id: change.id },
      };
    case "clientUpserted":
      return {
        version: 1,
        revision,
        type: "clientUpserted",
        payload: {
          ...change.clientSession,
          current: change.clientSession.sessionId === currentSessionId,
        },
      };
    case "clientRemoved":
      return {
        version: 1,
        revision,
        type: "clientRemoved",
        payload: { sessionId: change.sessionId },
      };
  }
}

const VM_AGENT_STREAM_MAX_BYTES = 512 * 1024;
const VM_WORKSPACE_STREAM_MAX_BYTES = 2 * 1024 * 1024;
const VM_STREAM_MAX_ITEMS = 64;

const vmResyncRequired = {
  type: "resync-required" as const,
  reason: "slow-consumer" as const,
};

function vmAgentStreamItemByteSize(item: VmAgentStreamItem): number {
  if (item.type === "snapshot") {
    return item.agents.reduce(
      (sum, agent) => sum + agent.name.length + agent.purpose.length + 256,
      512,
    );
  }
  if (item.type === "upsert") {
    return item.agent.name.length + item.agent.purpose.length + 512;
  }
  return 256;
}

function vmWorkspaceStreamItemByteSize(item: VmAgentWorkspaceStreamItem): number {
  return item.type === "resync-required"
    ? 256
    : terminalStreamTextEncoder.encode(JSON.stringify(item)).byteLength + 512;
}

function vmAttentionStreamItemByteSize(item: VmAgentAttentionStreamItem): number {
  return item.type === "resync-required"
    ? 256
    : terminalStreamTextEncoder.encode(JSON.stringify(item)).byteLength + 512;
}

function vmCollaborationStreamItemByteSize(item: VmAgentCollaborationWireStreamItem): number {
  return item.type === "resync-required"
    ? 256
    : terminalStreamTextEncoder.encode(JSON.stringify(item)).byteLength + 512;
}

type WsRpc = RpcGroup.Rpcs<typeof WsRpcGroup>;
type RpcNamespace<Tag = WsRpc["_tag"]> = Tag extends `${infer Namespace}.${string}`
  ? Namespace
  : never;
type HandlerServices =
  | AgentCalls
  | Crypto.Crypto
  | FileSystem.FileSystem
  | OrchestrationEngine.OrchestrationEngineService
  | Path.Path
  | ProjectFaviconResolver
  | ProjectionSnapshotQuery.ProjectionSnapshotQuery
  | Scope.Scope
  | ServerConfig.ServerConfig
  | ServerSecretStore
  | SqlClient
  | TraceDiagnostics.TraceDiagnostics
  | VmAgentStore
  | VmAgentWorkspace.VmAgentWorkspace
  | WorkspacePaths.WorkspacePaths;

type WsHandlerSet<Definition extends WsRpc> = {
  readonly [Method in Definition as Method["_tag"]]: Rpc.ToHandlerFn<Method, HandlerServices>;
};

function rpcGroupFor<const Namespace extends RpcNamespace>(
  ...namespaces: ReadonlyArray<Namespace>
) {
  const definitions = Array.from(WsRpcGroup.requests.values()).filter(
    (rpc): rpc is Extract<WsRpc, { readonly _tag: `${Namespace}.${string}` }> =>
      namespaces.some((namespace) => rpc._tag.startsWith(`${namespace}.`)),
  );
  return RpcGroup.make(...definitions);
}

// Keep the handler dependency calculation bounded as the RPC catalog grows.
// This only groups handler registration; clients still use the full wire protocol.
const agentRpcGroup = rpcGroupFor("vmAgent", "agentMode", "messages");
const previewRpcGroup = rpcGroupFor(
  "preview",
  "previewAccounts",
  "previewCredentials",
  "previewPasskeys",
  "previewAutomation",
  "remoteControl",
  "hostApproval",
);
const workspaceRpcGroup = rpcGroupFor(
  "orchestration",
  "projects",
  "filesystem",
  "threadArtifacts",
  "terminal",
  "vcs",
  "git",
  "sourceControl",
  "code",
  "shell",
  "review",
  "assets",
);
const serverRpcGroup = WsRpcGroup.omit(
  ...Array.from(agentRpcGroup.requests.values(), (rpc) => rpc._tag),
  ...Array.from(previewRpcGroup.requests.values(), (rpc) => rpc._tag),
  ...Array.from(workspaceRpcGroup.requests.values(), (rpc) => rpc._tag),
);

const makeWsRpcHandlers = (
  currentSession: EnvironmentAuth.AuthenticatedSession,
  previewAutomationBroker: PreviewAutomationBroker.PreviewAutomationBroker["Service"],
  remoteControlBroker: RemoteControlBroker.RemoteControlBroker["Service"],
  hostApprovalBroker: HostApprovalBroker.HostApprovalBroker["Service"],
  tabAudioRelay: TabAudioRelay.TabAudioRelay["Service"],
  remoteFrameRelay: RemoteFrameRelay.RemoteFrameRelay["Service"],
  previewMediaBroker: PreviewMediaBroker.PreviewMediaBroker["Service"],
) =>
  Effect.gen(function* () {
    const currentSessionId = currentSession.sessionId;
    const webPush = yield* WebPush;
    const sparkPush = yield* SparkPush;
    const crypto = yield* Crypto.Crypto;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
    const threadSubscriptionRegistry = yield* ThreadSubscriptionRegistry.ThreadSubscriptionRegistry;
    const orchestrationEngine = yield* OrchestrationEngine.OrchestrationEngineService;
    const pausedThreadResumer = yield* PausedThreadResumer;
    const commandReceipts = yield* OrchestrationCommandReceiptRepository;
    const threadPendingWorkSignal = yield* ThreadPendingWorkSignal.ThreadPendingWorkSignal;
    const checkpointDiffQuery = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const keybindings = yield* Keybindings.Keybindings;
    const externalLauncher = yield* ExternalLauncher.ExternalLauncher;
    const executableConfirmations = createExecutableConfirmations(yield* HostProcessPlatform, () =>
      performance.now(),
    );
    const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
    const review = yield* ReviewService.ReviewService;
    const vcsProvisioning = yield* VcsProvisioningService.VcsProvisioningService;
    const vcsStatusBroadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
    const terminalManager = yield* TerminalManager.TerminalManager;
    const vmManager = yield* VmManager.VmManager;
    const vmAgentWorkspace = yield* VmAgentWorkspace.VmAgentWorkspace;
    const vmAgentTaskScheduler = yield* VmAgentTaskScheduler.VmAgentTaskScheduler;
    const vmAgentCollaboration = yield* VmAgentCollaboration.VmAgentCollaboration;
    const vmAgentStore = yield* VmAgentStore;
    const agentCalls = yield* AgentCalls;
    const agentModeAutoAnswers = yield* AgentModeAutoAnswers;
    const agentMessages = yield* AgentMessages;
    const agentCallLive = yield* AgentCallLive;
    const textGeneration = yield* TextGeneration.TextGeneration;
    const followUpSuggestions = yield* FollowUpSuggestions;
    const previewManager = yield* PreviewManager.PreviewManager;
    const portDiscovery = yield* PortScanner.PortDiscovery;
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    const providerMaintenanceRunner = yield* ProviderMaintenanceRunner.ProviderMaintenanceRunner;
    const providerAccountSwitch = yield* ProviderAccountSwitch.ProviderAccountSwitch;
    const serverSelfUpdate = yield* ServerSelfUpdate.ServerSelfUpdate;
    const config = yield* ServerConfig.ServerConfig;
    const lifecycleEvents = yield* ServerLifecycleEvents.ServerLifecycleEvents;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
    const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
    const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
    const codeGitService = yield* CodeGitService.CodeGitService;
    const codeLspService = yield* CodeLspService.CodeLspService;
    const codeDebugService = yield* CodeDebugService.CodeDebugService;
    const projectSetupScriptRunner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
    const rpcClientIds = yield* Ref.make(new Set<RpcClientId>());
    // Proof that a client exists, independent of whether it reports activity.
    // `rpcClientIds` above is only ever populated *by* the activity report, so
    // on its own it can never distinguish a silent client from no client.
    yield* backgroundPolicy.registerConnection(currentSessionId);
    yield* Effect.addFinalizer(() =>
      Ref.get(rpcClientIds).pipe(
        Effect.flatMap((clientIds) =>
          Effect.forEach(
            clientIds,
            (clientId) => backgroundPolicy.removeRpcClient(currentSessionId, clientId),
            {
              discard: true,
            },
          ),
        ),
        Effect.ignore,
      ),
    );
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const sourceControlDiscovery = yield* SourceControlDiscovery.SourceControlDiscovery;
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
    const sourceControlRepositories =
      yield* SourceControlRepositoryService.SourceControlRepositoryService;
    const bootstrapCredentials = yield* PairingGrantStore.PairingGrantStore;
    const sessions = yield* SessionStore.SessionStore;
    const processDiagnostics = yield* ProcessDiagnostics.ProcessDiagnostics;
    const processResourceMonitor = yield* ProcessResourceMonitor.ProcessResourceMonitor;
    const resourceTelemetry = yield* ResourceTelemetry.ResourceTelemetry;
    const hostVitals = yield* HostVitalsMonitor.HostVitalsMonitor;
    const appUpdate = yield* AppUpdateService.AppUpdateService;
    const devices = yield* DeviceManager.DeviceManager;
    const relayedEnvironments = yield* RelayedEnvironments;
    const httpClient = yield* HttpClient.HttpClient;
    const projectFolderUsage = yield* ProjectFolderUsage.ProjectFolderUsage;
    const projectFolderRemoval = yield* ProjectFolderRemoval.ProjectFolderRemoval;
    const databaseStorage = yield* DatabaseCompaction.DatabaseStorage;
    const chatHistoryCleanup = yield* makeChatHistoryCleanup(orchestrationEngine.dispatch);
    const threadArtifacts = yield* ThreadArtifactService;
    const authorizationError = (requiredScope: AuthEnvironmentScope) =>
      new EnvironmentAuthorizationError({
        message: `The authenticated token is missing required scope: ${requiredScope}.`,
        requiredScope,
      });
    const authorizeEffect = <A, E, R>(
      requiredScope: AuthEnvironmentScope,
      effect: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E | EnvironmentAuthorizationError, R> =>
      currentSession.scopes.includes(requiredScope)
        ? effect
        : Effect.fail(authorizationError(requiredScope));
    const authorizeStream = <A, E, R>(
      requiredScope: AuthEnvironmentScope,
      stream: Stream.Stream<A, E, R>,
    ): Stream.Stream<A, E | EnvironmentAuthorizationError, R> =>
      currentSession.scopes.includes(requiredScope)
        ? stream
        : Stream.fail(authorizationError(requiredScope));
    // The Solla Code desktop app talking to its own backend over the trusted
    // bootstrap channel, as opposed to any paired client.
    const isLocalDesktopSession =
      currentSession.subject === "desktop-bootstrap" &&
      currentSession.method === "bearer-access-token";
    const authorizeDesktopHostEffect = <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E | EnvironmentAuthorizationError, R> =>
      isLocalDesktopSession
        ? effect
        : Effect.fail(
            new EnvironmentAuthorizationError({
              message:
                "Remote-control host operations are only available to the local Solla Code desktop app.",
              requiredScope: AuthOrchestrationOperateScope,
            }),
          );
    const observeRpcEffect = <A, E, R>(
      method: string,
      effect: Effect.Effect<A, E, R>,
      traceAttributes?: Readonly<Record<string, unknown>>,
    ) =>
      instrumentRpcEffect(
        method,
        authorizeEffect(requiredScopeForRpcMethod(method), effect),
        traceAttributes,
      );
    const observeRpcStream = <A, E, R>(
      method: string,
      stream: Stream.Stream<A, E, R>,
      traceAttributes?: Readonly<Record<string, unknown>>,
    ) =>
      instrumentRpcStream(
        method,
        authorizeStream(requiredScopeForRpcMethod(method), stream),
        traceAttributes,
      );
    const observeRpcStreamEffect = <A, StreamError, StreamContext, EffectError, EffectContext>(
      method: string,
      effect: Effect.Effect<
        Stream.Stream<A, StreamError, StreamContext>,
        EffectError,
        EffectContext
      >,
      traceAttributes?: Readonly<Record<string, unknown>>,
    ) =>
      instrumentRpcStreamEffect(
        method,
        authorizeEffect(requiredScopeForRpcMethod(method), effect),
        traceAttributes,
      );
    const toDispatchCommandError = (cause: unknown, fallbackMessage: string) =>
      isOrchestrationDispatchCommandError(cause)
        ? cause
        : new OrchestrationDispatchCommandError({
            message: cause instanceof Error ? cause.message : fallbackMessage,
            cause,
          });
    const randomUUID = crypto.randomUUIDv4.pipe(
      Effect.mapError((cause) =>
        toDispatchCommandError(cause, "Failed to generate orchestration command identifier."),
      ),
    );
    const serverEventId = randomUUID.pipe(Effect.map(EventId.make));
    const serverCommandId = (tag: string) =>
      randomUUID.pipe(Effect.map((uuid) => CommandId.make(`server:${tag}:${uuid}`)));

    const resolveVmAgentRulesFile = Effect.fn("Ws.resolveVmAgentRulesFile")(function* (
      vmAgentId: VmAgentId,
    ) {
      const agent = yield* vmAgentStore.getById(vmAgentId).pipe(
        Effect.mapError(
          (error) =>
            new VmAgentWorkspaceOperationError({
              operation: "resolving agent rules",
              detail: error.message,
            }),
        ),
      );
      if (Option.isNone(agent)) {
        return yield* new VmAgentNotFoundError({ vmAgentId });
      }
      if (agent.value.threadId === null) {
        return yield* new VmAgentWorkspaceOperationError({
          operation: "resolving agent rules",
          detail: "The agent has no dedicated chat session.",
        });
      }
      const thread = yield* projectionSnapshotQuery.getThreadShellById(agent.value.threadId).pipe(
        Effect.mapError(
          (error) =>
            new VmAgentWorkspaceOperationError({
              operation: "resolving agent rules",
              detail: error.message,
            }),
        ),
      );
      if (Option.isNone(thread) || thread.value.worktreePath === null) {
        return yield* new VmAgentWorkspaceOperationError({
          operation: "resolving agent rules",
          detail: "The agent does not have a dedicated working directory yet.",
        });
      }
      const rulesPath = resolveVmAgentRulesPath(
        path,
        config.agentsWorkspaceDir,
        thread.value.worktreePath,
      );
      if (rulesPath === null) {
        return yield* new VmAgentWorkspaceOperationError({
          operation: "resolving agent rules",
          detail: "The agent working directory is not isolated below the agents directory.",
        });
      }
      return {
        rulesPath,
        claudeRulesPath: path.join(path.dirname(rulesPath), "CLAUDE.md"),
      };
    });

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

    const appendSetupScriptActivity = (input: {
      readonly threadId: ThreadId;
      readonly kind: "setup-script.requested" | "setup-script.started" | "setup-script.failed";
      readonly summary: string;
      readonly createdAt: string;
      readonly payload: Record<string, unknown>;
      readonly tone: "info" | "error";
    }) =>
      Effect.all({
        commandId: serverCommandId("setup-script-activity"),
        activityId: serverEventId,
      }).pipe(
        Effect.flatMap(({ commandId, activityId }) =>
          orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId,
            threadId: input.threadId,
            activity: {
              id: activityId,
              tone: input.tone,
              kind: input.kind,
              summary: input.summary,
              payload: input.payload,
              turnId: null,
              createdAt: input.createdAt,
            },
            createdAt: input.createdAt,
          }),
        ),
      );

    const toBootstrapDispatchCommandCauseError = (cause: Cause.Cause<unknown>) => {
      const error = Cause.squash(cause);
      return isOrchestrationDispatchCommandError(error)
        ? error
        : new OrchestrationDispatchCommandError({
            message:
              error instanceof Error ? error.message : "Failed to bootstrap thread turn start.",
            cause,
          });
    };

    const toShellStreamEvent = (
      event: OrchestrationEvent,
    ): Effect.Effect<Option.Option<OrchestrationShellStreamEvent>, never, never> => {
      switch (event.type) {
        case "project.created":
        case "project.meta-updated":
          return projectUpsertOrRemove(event.payload.projectId, event.sequence);
        case "project.deleted":
          return Effect.succeed(
            Option.some({
              kind: "project-removed" as const,
              sequence: event.sequence,
              projectId: event.payload.projectId,
            }),
          );
        case "thread.deleted":
        case "thread.archived":
          return Effect.succeed(
            Option.some({
              kind: "thread-removed" as const,
              sequence: event.sequence,
              threadId: event.payload.threadId,
            }),
          );
        case "thread.unarchived":
          return threadUpsertOrRemove(event.payload.threadId, event.sequence);
        default:
          if (event.aggregateKind !== "thread") {
            return Effect.succeed(Option.none());
          }
          return threadUpsertOrRemove(ThreadId.make(event.aggregateId), event.sequence);
      }
    };

    // Coalescing makes each projection read represent every event for that
    // aggregate in the current window. Retry a typed persistence failure once
    // so a brief read failure cannot strand the shell at its previous state.
    // If both attempts fail, log and drop the stream item; treating an error as
    // a missing row would incorrectly remove a still-active aggregate.
    const retryShellProjectionRead = <A, E>(
      aggregateKind: "project" | "thread",
      aggregateId: string,
      read: Effect.Effect<A, E>,
    ): Effect.Effect<Option.Option<A>, never, never> =>
      read.pipe(
        Effect.retry({ times: 1 }),
        Effect.map(Option.some),
        Effect.tapError((error) =>
          Effect.logWarning("orchestration shell projection refetch failed", {
            aggregateKind,
            aggregateId,
            error,
          }),
        ),
        Effect.orElseSucceed(() => Option.none()),
      );

    const projectUpsertOrRemove = (
      projectId: ProjectId,
      sequence: number,
    ): Effect.Effect<Option.Option<OrchestrationShellStreamEvent>, never, never> =>
      retryShellProjectionRead(
        "project",
        projectId,
        projectionSnapshotQuery.getProjectShellById(projectId),
      ).pipe(
        Effect.map(
          Option.flatMap((project) =>
            Option.match(project, {
              onNone: () =>
                Option.some<OrchestrationShellStreamEvent>({
                  kind: "project-removed" as const,
                  sequence,
                  projectId,
                }),
              onSome: (nextProject) =>
                Option.some<OrchestrationShellStreamEvent>({
                  kind: "project-upserted" as const,
                  sequence,
                  project: nextProject,
                }),
            }),
          ),
        ),
      );

    // Refetch a thread's shell and emit an upsert if it is still active, or a
    // `thread-removed` if the projection has no active row for it. Emitting a
    // removal on a `none` (rather than dropping the event) is what keeps
    // coalescing correct: when a burst collapses a `thread.deleted`/`archived`
    // into a later refetchable event for the same thread, the refetch returns
    // `none` for the now-inactive row and this still tells the sidebar to drop
    // it. A `thread-removed` the client does not have is a harmless no-op. The
    // projection commits in the same transaction before the event publishes,
    // so a `none` reliably means the thread is deleted or archived, not
    // not-yet-persisted.
    const threadUpsertOrRemove = (
      threadId: ThreadId,
      sequence: number,
    ): Effect.Effect<Option.Option<OrchestrationShellStreamEvent>, never, never> =>
      retryShellProjectionRead(
        "thread",
        threadId,
        projectionSnapshotQuery.getThreadShellById(threadId),
      ).pipe(
        Effect.map(
          Option.flatMap((thread) =>
            Option.match(thread, {
              onNone: () =>
                Option.some<OrchestrationShellStreamEvent>({
                  kind: "thread-removed" as const,
                  sequence,
                  threadId,
                }),
              onSome: (nextThread) =>
                Option.some<OrchestrationShellStreamEvent>({
                  kind: "thread-upserted" as const,
                  sequence,
                  thread: nextThread,
                }),
            }),
          ),
        ),
      );

    // Turn a batch of domain events into shell stream items, coalescing by
    // aggregate first. `toShellStreamEvent` re-reads the *current* projected
    // shell for an aggregate, so within a batch only the latest event per
    // aggregate matters: a burst of streaming `thread.message-sent` deltas for
    // one thread collapses into a single shell refetch, and an unrelated
    // `thread.created` in the same batch is never stuck behind those DB reads.
    //
    // Input events arrive in ascending sequence; we keep the last (highest
    // sequence) event per aggregate, then re-sort ascending before emitting so
    // the client — which applies shell items strictly by increasing sequence
    // and drops any `sequence <= snapshotSequence` — never skips a coalesced
    // item. The refetch runs with bounded concurrency (order-preserving).
    const SHELL_REFETCH_CONCURRENCY = 8;
    const coalesceShellEvents = (
      events: ReadonlyArray<OrchestrationEvent>,
    ): Effect.Effect<ReadonlyArray<OrchestrationShellStreamEvent>, never, never> =>
      Effect.gen(function* () {
        if (events.length === 0) {
          return [];
        }
        const latestByAggregate = new Map<string, OrchestrationEvent>();
        for (const event of events) {
          latestByAggregate.set(`${event.aggregateKind}:${event.aggregateId}`, event);
        }
        const survivors = Array.from(latestByAggregate.values()).sort(
          (left, right) => left.sequence - right.sequence,
        );
        const shellEvents = yield* Effect.forEach(survivors, toShellStreamEvent, {
          concurrency: SHELL_REFETCH_CONCURRENCY,
        });
        return shellEvents.flatMap((option) => (Option.isSome(option) ? [option.value] : []));
      });

    // Small time/size window over which to coalesce shell events. The window
    // bounds the worst-case added latency for a brand-new thread to appear in
    // the sidebar (imperceptible), while collapsing high-frequency streaming
    // traffic so it can't serialize the shell stream behind per-event DB reads.
    const SHELL_COALESCE_WINDOW = Duration.millis(50);
    const SHELL_COALESCE_MAX_CHUNK = 512;
    // A busy streaming turn emits one item per assistant delta plus one per
    // tool activity, and the buffer must also absorb everything published
    // while a multi-MB snapshot is loading or crossing a slow link. At 256
    // a single live turn overflowed the buffer, forcing a resync — whose
    // snapshot load overflowed again, looping "Catching up" forever on
    // remote clients and dropping live deltas until a remount.
    const PROJECTION_LIVE_BUFFER_CAPACITY = 4096;
    const coalesceShellStream = <E, R>(
      stream: Stream.Stream<OrchestrationEvent, E, R>,
    ): Stream.Stream<OrchestrationShellStreamEvent, E, R> =>
      stream.pipe(
        Stream.groupedWithin(SHELL_COALESCE_MAX_CHUNK, SHELL_COALESCE_WINDOW),
        Stream.mapEffect(coalesceShellEvents),
        Stream.flatMap((items) => Stream.fromIterable(items)),
      );

    type ShellLiveInput =
      | { readonly kind: "event"; readonly event: OrchestrationEvent }
      | { readonly kind: "pending-work"; readonly threadId: ThreadId }
      | { readonly kind: "synchronized" }
      | { readonly kind: "resync-required" };

    // Read a thread's current pending work for a scheduler transition that
    // produced no event. Reuses the shell read so the value can never
    // disagree with the one a `thread-upserted` would have carried; a thread
    // the projection no longer holds is simply dropped, since `thread-removed`
    // is the event path's job.
    const threadPendingWorkItem = (
      threadId: ThreadId,
    ): Effect.Effect<Option.Option<OrchestrationShellStreamItem>, never, never> =>
      retryShellProjectionRead(
        "thread",
        threadId,
        projectionSnapshotQuery.getThreadShellById(threadId),
      ).pipe(
        Effect.map(
          Option.flatMap(
            Option.map((thread) => ({
              kind: "thread-pending-work" as const,
              threadId,
              pendingWork: thread.pendingWork ?? null,
            })),
          ),
        ),
      );

    // One marker-free stretch of the live stream: the events coalesce as
    // usual, then any pending-work signal the events did not already cover.
    const coalesceShellSegment = (
      events: ReadonlyArray<OrchestrationEvent>,
      pendingWorkThreadIds: ReadonlySet<ThreadId>,
    ): Effect.Effect<ReadonlyArray<OrchestrationShellStreamItem>, never, never> =>
      Effect.gen(function* () {
        const items: Array<OrchestrationShellStreamItem> = [
          ...(yield* coalesceShellEvents(events)),
        ];
        // A thread with an event in this window just refetched its entire
        // shell, pendingWork included, so its signal would only repeat that
        // read — and a scheduler transition is usually *caused* by the event
        // next to it, which is where most signals land.
        const refetched = new Set(
          events
            .filter((event) => event.aggregateKind === "thread")
            .map((event) => event.aggregateId),
        );
        const uncovered = Array.from(pendingWorkThreadIds).filter(
          (threadId) => !refetched.has(threadId),
        );
        const pendingWorkItems = yield* Effect.forEach(uncovered, threadPendingWorkItem, {
          concurrency: SHELL_REFETCH_CONCURRENCY,
        });
        for (const item of pendingWorkItems) {
          if (Option.isSome(item)) {
            items.push(item.value);
          }
        }
        return items;
      });

    // A completion marker is queued alongside raw live events so it cannot
    // overtake an event still waiting in the coalescing window. Split each
    // batch at markers and coalesce only the segments on either side.
    const coalesceShellLiveInputs = (
      inputs: ReadonlyArray<ShellLiveInput>,
    ): Effect.Effect<ReadonlyArray<OrchestrationShellStreamItem>, never, never> =>
      Effect.gen(function* () {
        const output: Array<OrchestrationShellStreamItem> = [];
        let pendingEvents: Array<OrchestrationEvent> = [];
        let pendingWorkThreadIds = new Set<ThreadId>();

        for (const input of inputs) {
          if (input.kind === "event") {
            pendingEvents.push(input.event);
            continue;
          }
          if (input.kind === "pending-work") {
            pendingWorkThreadIds.add(input.threadId);
            continue;
          }

          output.push(...(yield* coalesceShellSegment(pendingEvents, pendingWorkThreadIds)));
          pendingEvents = [];
          pendingWorkThreadIds = new Set();
          output.push({ kind: input.kind });
        }

        output.push(...(yield* coalesceShellSegment(pendingEvents, pendingWorkThreadIds)));
        return output;
      });

    const coalesceShellLiveStream = <E, R>(
      stream: Stream.Stream<ShellLiveInput, E, R>,
    ): Stream.Stream<OrchestrationShellStreamItem, E, R> =>
      stream.pipe(
        Stream.groupedWithin(SHELL_COALESCE_MAX_CHUNK, SHELL_COALESCE_WINDOW),
        Stream.mapEffect(coalesceShellLiveInputs),
        Stream.flatMap((items) => Stream.fromIterable(items)),
      );

    const dispatchBootstrapTurnStart = (
      command: Extract<OrchestrationCommand, { type: "thread.turn.start" }>,
    ): Effect.Effect<{ readonly sequence: number }, OrchestrationDispatchCommandError> =>
      Effect.gen(function* () {
        const bootstrap = command.bootstrap;
        const { bootstrap: _bootstrap, ...finalTurnStartCommand } = command;
        let createdThread = false;
        let targetProjectId = bootstrap?.createThread?.projectId;
        let targetProjectCwd = bootstrap?.prepareWorktree?.projectCwd;
        let targetWorktreePath = bootstrap?.createThread?.worktreePath ?? null;

        const cleanupCreatedThread = () =>
          createdThread
            ? serverCommandId("bootstrap-thread-delete").pipe(
                Effect.flatMap((commandId) =>
                  orchestrationEngine.dispatch({
                    type: "thread.delete",
                    commandId,
                    threadId: command.threadId,
                  }),
                ),
                Effect.ignoreCause({ log: true }),
              )
            : Effect.void;

        const recordSetupScriptLaunchFailure = (input: {
          readonly error: ProjectSetupScriptRunner.ProjectSetupScriptRunnerError;
          readonly requestedAt: string;
          readonly worktreePath: string;
        }) => {
          const detail = projectSetupScriptCompatibilityDetail(input.error);
          return appendSetupScriptActivity({
            threadId: command.threadId,
            kind: "setup-script.failed",
            summary: "Setup script failed to start",
            createdAt: input.requestedAt,
            payload: {
              detail,
              worktreePath: input.worktreePath,
            },
            tone: "error",
          }).pipe(
            Effect.ignoreCause({ log: false }),
            Effect.flatMap(() =>
              Effect.logWarning("bootstrap turn start failed to launch setup script", {
                threadId: command.threadId,
                worktreePath: input.worktreePath,
                detail,
              }),
            ),
          );
        };

        const recordSetupScriptStarted = (input: {
          readonly requestedAt: string;
          readonly worktreePath: string;
          readonly scriptId: string;
          readonly scriptName: string;
          readonly terminalId: string;
        }) =>
          Effect.gen(function* () {
            const startedAt = yield* nowIso;
            const payload = {
              scriptId: input.scriptId,
              scriptName: input.scriptName,
              terminalId: input.terminalId,
              worktreePath: input.worktreePath,
            };
            yield* Effect.all([
              appendSetupScriptActivity({
                threadId: command.threadId,
                kind: "setup-script.requested",
                summary: "Starting setup script",
                createdAt: input.requestedAt,
                payload,
                tone: "info",
              }),
              appendSetupScriptActivity({
                threadId: command.threadId,
                kind: "setup-script.started",
                summary: "Setup script started",
                createdAt: startedAt,
                payload,
                tone: "info",
              }),
            ]).pipe(
              Effect.asVoid,
              Effect.catch((error) =>
                Effect.logWarning(
                  "bootstrap turn start launched setup script but failed to record setup activity",
                  {
                    threadId: command.threadId,
                    worktreePath: input.worktreePath,
                    scriptId: input.scriptId,
                    terminalId: input.terminalId,
                    detail: error.message,
                  },
                ),
              ),
            );
          });

        const runSetupProgram = () =>
          Effect.gen(function* () {
            if (!bootstrap?.runSetupScript || !targetWorktreePath) {
              return;
            }
            const worktreePath = targetWorktreePath;
            const requestedAt = yield* nowIso;
            yield* projectSetupScriptRunner
              .runForThread({
                threadId: command.threadId,
                ...(targetProjectId ? { projectId: targetProjectId } : {}),
                ...(targetProjectCwd ? { projectCwd: targetProjectCwd } : {}),
                worktreePath,
              })
              .pipe(
                Effect.matchEffect({
                  onFailure: (error) =>
                    recordSetupScriptLaunchFailure({
                      error,
                      requestedAt,
                      worktreePath,
                    }),
                  onSuccess: (setupResult) => {
                    if (setupResult.status !== "started") {
                      return Effect.void;
                    }
                    return recordSetupScriptStarted({
                      requestedAt,
                      worktreePath,
                      scriptId: setupResult.scriptId,
                      scriptName: setupResult.scriptName,
                      terminalId: setupResult.terminalId,
                    });
                  },
                }),
              );
          });

        const bootstrapProgram = Effect.gen(function* () {
          const existingThread = bootstrap?.createThread
            ? yield* projectionSnapshotQuery
                .getThreadShellById(command.threadId)
                .pipe(Effect.map(Option.getOrUndefined))
            : undefined;
          if (
            existingThread &&
            bootstrap?.createThread &&
            existingThread.projectId !== bootstrap.createThread.projectId
          ) {
            return yield* new OrchestrationDispatchCommandError({
              message: "The saved message's thread belongs to a different project.",
            });
          }
          // A terminal launch or an interrupted bootstrap may already have
          // created this exact preallocated thread. Its saved send still owns
          // the same thread ID and must be allowed to finish.
          if (bootstrap?.createThread && !existingThread) {
            yield* orchestrationEngine.dispatch({
              type: "thread.create",
              commandId: yield* serverCommandId("bootstrap-thread-create"),
              threadId: command.threadId,
              projectId: bootstrap.createThread.projectId,
              title: bootstrap.createThread.title,
              modelSelection: bootstrap.createThread.modelSelection,
              runtimeMode: bootstrap.createThread.runtimeMode,
              interactionMode: bootstrap.createThread.interactionMode,
              branch: bootstrap.createThread.branch,
              worktreePath: bootstrap.createThread.worktreePath,
              createdAt: bootstrap.createThread.createdAt,
            });
            createdThread = true;
          }

          if (bootstrap?.prepareWorktree) {
            let worktreeBaseRef = bootstrap.prepareWorktree.baseBranch;
            if (bootstrap.prepareWorktree.startFromOrigin) {
              yield* gitWorkflow.fetchRemote({
                cwd: bootstrap.prepareWorktree.projectCwd,
                remoteName: "origin",
              });
              const resolvedRemoteBase = yield* gitWorkflow.resolveRemoteTrackingCommit({
                cwd: bootstrap.prepareWorktree.projectCwd,
                refName: bootstrap.prepareWorktree.baseBranch,
                fallbackRemoteName: "origin",
              });
              worktreeBaseRef = resolvedRemoteBase.commitSha;
            }
            const worktree = yield* gitWorkflow.createWorktree({
              cwd: bootstrap.prepareWorktree.projectCwd,
              refName: worktreeBaseRef,
              newRefName: bootstrap.prepareWorktree.branch,
              baseRefName: bootstrap.prepareWorktree.baseBranch,
              path: null,
            });
            targetWorktreePath = worktree.worktree.path;
            yield* orchestrationEngine.dispatch({
              type: "thread.meta.update",
              commandId: yield* serverCommandId("bootstrap-thread-meta-update"),
              threadId: command.threadId,
              branch: worktree.worktree.refName,
              worktreePath: targetWorktreePath,
            });
            yield* refreshGitStatus(targetWorktreePath);
          }

          yield* runSetupProgram();

          return yield* orchestrationEngine.dispatch(finalTurnStartCommand);
        });

        return yield* bootstrapProgram.pipe(
          Effect.catchCause((cause) => {
            const dispatchError = toBootstrapDispatchCommandCauseError(cause);
            if (Cause.hasInterruptsOnly(cause)) {
              return Effect.fail(dispatchError);
            }
            return cleanupCreatedThread().pipe(Effect.flatMap(() => Effect.fail(dispatchError)));
          }),
        );
      });

    /** A project, and whether its folder may go to the Trash along with it. */
    const checkFolderRemoval = (projectId: ProjectId) =>
      Effect.gen(function* () {
        const toRemovalError = (cause: { readonly message: string }) =>
          new ProjectFolderRemovalError({ detail: cause.message });
        const snapshot = yield* projectionSnapshotQuery
          .getShellSnapshot()
          .pipe(Effect.mapError(toRemovalError));
        const project = snapshot.projects.find((candidate) => candidate.id === projectId);
        if (project === undefined) {
          return yield* new ProjectFolderRemovalError({
            detail: `Unknown project: ${projectId}`,
          });
        }
        const check = yield* projectFolderRemoval.check({
          project,
          otherProjects: snapshot.projects.filter((candidate) => candidate.id !== projectId),
        });
        return { check };
      });

    const dispatchNormalizedCommand = (
      normalizedCommand: OrchestrationCommand,
    ): Effect.Effect<{ readonly sequence: number }, OrchestrationDispatchCommandError> => {
      const dispatchEffect =
        normalizedCommand.type === "thread.turn.start" && normalizedCommand.bootstrap
          ? replayOrBootstrapTurn(
              normalizedCommand.commandId,
              dispatchBootstrapTurnStart(normalizedCommand),
            ).pipe(Effect.provideService(OrchestrationCommandReceiptRepository, commandReceipts))
          : orchestrationEngine
              .dispatch(normalizedCommand)
              .pipe(
                Effect.mapError((cause) =>
                  toDispatchCommandError(cause, "Failed to dispatch orchestration command"),
                ),
              );

      return startup
        .enqueueCommand(dispatchEffect)
        .pipe(
          Effect.mapError((cause) =>
            toDispatchCommandError(cause, "Failed to dispatch orchestration command"),
          ),
        );
    };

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

    const refreshGitStatus = (cwd: string) =>
      vcsStatusBroadcaster
        .refreshStatus(cwd)
        .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach, Effect.asVoid);

    const handlers: WsHandlerSet<WsRpc> = {
      [ORCHESTRATION_WS_METHODS.dispatchCommand]: (command) =>
        observeRpcEffect(
          ORCHESTRATION_WS_METHODS.dispatchCommand,
          Effect.gen(function* () {
            const normalizedCommand = yield* normalizeDispatchCommand(command);
            const shouldStopSessionAfterArchive =
              normalizedCommand.type === "thread.archive"
                ? yield* projectionSnapshotQuery
                    .getThreadShellById(normalizedCommand.threadId)
                    .pipe(
                      Effect.map(
                        Option.match({
                          onNone: () => false,
                          onSome: (thread) =>
                            thread.session !== null && thread.session.status !== "stopped",
                        }),
                      ),
                      Effect.orElseSucceed(() => false),
                    )
                : false;
            const result = yield* dispatchNormalizedCommand(normalizedCommand);
            if (normalizedCommand.type === "thread.archive") {
              if (shouldStopSessionAfterArchive) {
                yield* Effect.gen(function* () {
                  const stopCommand = yield* normalizeDispatchCommand({
                    type: "thread.session.stop",
                    commandId: CommandId.make(
                      `session-stop-for-archive:${normalizedCommand.commandId}`,
                    ),
                    threadId: normalizedCommand.threadId,
                    createdAt: yield* nowIso,
                  });

                  yield* dispatchNormalizedCommand(stopCommand);
                }).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("failed to stop provider session during archive", {
                      threadId: normalizedCommand.threadId,
                      cause,
                    }),
                  ),
                );
              }

              yield* terminalManager.close({ threadId: normalizedCommand.threadId }).pipe(
                Effect.catch((error) =>
                  Effect.logWarning("failed to close thread terminals after archive", {
                    threadId: normalizedCommand.threadId,
                    error: error.message,
                  }),
                ),
              );
            }
            return result;
          }).pipe(
            Effect.mapError((cause) =>
              isOrchestrationDispatchCommandError(cause)
                ? cause
                : new OrchestrationDispatchCommandError({
                    message: "Failed to dispatch orchestration command",
                    cause,
                  }),
            ),
          ),
          { "rpc.aggregate": "orchestration" },
        ),
      [ORCHESTRATION_WS_METHODS.getTurnDiff]: (input) =>
        observeRpcEffect(
          ORCHESTRATION_WS_METHODS.getTurnDiff,
          checkpointDiffQuery.getTurnDiff(input).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationGetTurnDiffError({
                  message: "Failed to load turn diff",
                  cause,
                }),
            ),
          ),
          { "rpc.aggregate": "orchestration" },
        ),
      [ORCHESTRATION_WS_METHODS.getFullThreadDiff]: (input) =>
        observeRpcEffect(
          ORCHESTRATION_WS_METHODS.getFullThreadDiff,
          checkpointDiffQuery.getFullThreadDiff(input).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationGetFullThreadDiffError({
                  message: "Failed to load full thread diff",
                  cause,
                }),
            ),
          ),
          { "rpc.aggregate": "orchestration" },
        ),
      [ORCHESTRATION_WS_METHODS.searchThreads]: (input) =>
        observeRpcEffect(
          ORCHESTRATION_WS_METHODS.searchThreads,
          projectionSnapshotQuery.searchThreads(input).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestrationSearchThreadsError({
                  message: "Failed to search threads",
                  cause,
                }),
            ),
          ),
          { "rpc.aggregate": "orchestration" },
        ),
      [ORCHESTRATION_WS_METHODS.getProjectStatistics]: () =>
        observeRpcEffect(
          ORCHESTRATION_WS_METHODS.getProjectStatistics,
          Effect.gen(function* () {
            const readRows = projectionSnapshotQuery.getProjectStatisticsRows;
            if (readRows === undefined) {
              return yield* new OrchestrationGetProjectStatisticsError({
                message: "Project statistics are unavailable on this server.",
              });
            }
            // The folder may not exist yet: nothing attached is nothing stored.
            const names = yield* fileSystem
              .readDirectory(config.attachmentsDir)
              .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
            const files = yield* Effect.forEach(
              names,
              (name) =>
                fileSystem.stat(path.join(config.attachmentsDir, name)).pipe(
                  Effect.map((info) => ({
                    name,
                    bytes: info.type === "File" ? Number(info.size) : 0,
                  })),
                  Effect.orElseSucceed(() => ({ name, bytes: 0 })),
                ),
              { concurrency: 16 },
            );
            const attachmentBytes = attachmentBytesByThreadSegment(files);
            const rows = yield* readRows().pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetProjectStatisticsError({
                    message: "Failed to load project statistics",
                    cause,
                  }),
              ),
            );
            const nowEpochMs = yield* DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));
            return assembleProjectStatistics({
              rows,
              attachmentBytes: (threadId) =>
                attachmentBytes.get(toSafeThreadAttachmentSegment(threadId) ?? "") ?? 0,
              nowEpochMs,
            });
          }),
          { "rpc.aggregate": "orchestration" },
        ),
      [ORCHESTRATION_WS_METHODS.subscribeProjectFolders]: (_input) =>
        observeRpcStream(
          ORCHESTRATION_WS_METHODS.subscribeProjectFolders,
          projectFolderUsage.stream,
          { "rpc.aggregate": "orchestration" },
        ),
      [ORCHESTRATION_WS_METHODS.measureProjectFolders]: (input) =>
        observeRpcEffect(
          ORCHESTRATION_WS_METHODS.measureProjectFolders,
          projectFolderUsage.refresh(input.projectIds).pipe(Effect.as({})),
          { "rpc.aggregate": "orchestration" },
        ),
      [ORCHESTRATION_WS_METHODS.subscribeShell]: (input) =>
        observeRpcStreamEffect(
          ORCHESTRATION_WS_METHODS.subscribeShell,
          Effect.gen(function* () {
            yield* Effect.acquireRelease(
              threadSubscriptionRegistry.acquireShell(),
              threadSubscriptionRegistry.release,
            );
            // Coalesce the live shell stream per aggregate over a small window
            // so bursts of high-frequency events (streaming message deltas,
            // activity appends) collapse into a single shell refetch and never
            // serialize a brand-new thread's `thread.created` behind hundreds
            // of per-event DB reads. See coalesceShellStream.
            // Attach live delivery into a scope-bound buffer BEFORE loading any
            // snapshot or draining catch-up, otherwise an event published while
            // the snapshot query is in flight is lost (it is past the snapshot's
            // sequence but the live subscription is not attached yet). Every
            // path below emits from this same buffered live tail. Overlapping
            // events are deduped by sequence on the client.
            const liveBuffer = yield* ProjectionLiveBuffer.make<ShellLiveInput>({
              capacity: PROJECTION_LIVE_BUFFER_CAPACITY,
              resyncItem: { kind: "resync-required" },
            });
            yield* Effect.forkScoped(
              orchestrationEngine.streamDomainEvents.pipe(
                Stream.runForEach((event) => liveBuffer.offer({ kind: "event", event })),
              ),
              { startImmediately: true },
            );
            // Scheduler transitions append nothing to the event log, so a
            // thread whose queued work resolves after its last event would
            // otherwise keep whatever this client read last — the "Auto-
            // resuming" row that never stops counting. Attached to the same
            // buffer, before any snapshot, for the same reason events are.
            // Only for clients that asked: older ones cannot decode the item.
            if (input.requestPendingWorkUpdates === true) {
              yield* Effect.forkScoped(
                threadPendingWorkSignal.changes.pipe(
                  Stream.runForEach((threadId) =>
                    liveBuffer.offer({ kind: "pending-work", threadId }),
                  ),
                ),
                { startImmediately: true },
              );
            }
            const bufferedLiveStream = coalesceShellLiveStream(liveBuffer.stream);

            const loadSnapshot = projectionSnapshotQuery.getShellSnapshot().pipe(
              Effect.tapError((cause) =>
                Effect.logError("orchestration shell snapshot load failed", { cause }),
              ),
              Effect.mapError(
                (cause) =>
                  new OrchestrationGetSnapshotError({
                    message: "Failed to load orchestration shell snapshot",
                    cause,
                  }),
              ),
            );

            // Offer the completion marker into the same queue as live events.
            // Anything buffered while snapshot/replay work was in flight is
            // therefore delivered before the client is told it is synchronized.
            const synchronizedThenLive =
              input.requestCompletionMarker === true
                ? Stream.concat(
                    Stream.fromEffect(
                      liveBuffer
                        .offer({ kind: "synchronized" })
                        .pipe(
                          Effect.andThen(liveBuffer.takeAll),
                          Effect.flatMap(coalesceShellLiveInputs),
                        ),
                    ).pipe(Stream.flatMap((items) => Stream.fromIterable(items))),
                    bufferedLiveStream,
                  )
                : bufferedLiveStream;

            // When the client already holds a shell snapshot (cached, or loaded
            // over HTTP) it passes that snapshot's sequence, and we resume by
            // replaying shell events after it instead of re-sending the whole
            // projects/threads list over the socket. If the client is too far
            // behind, we fall back to a fresh snapshot instead of an unbounded
            // replay (see below).
            if (input.afterSequence !== undefined) {
              const afterSequence = input.afterSequence;
              const headSequence = yield* orchestrationEngine.latestSequence;
              const replayGap = headSequence - afterSequence;
              // Gap too large: replaying every intervening event (each a shell
              // refetch) is far more expensive than a single O(active-threads)
              // snapshot. A cursor ahead of this engine's authoritative state
              // is also invalid, so reset it with a snapshot. Send the snapshot
              // followed by the buffered live tail, exactly as the
              // no-afterSequence path does.
              if (replayGap < 0 || replayGap > SHELL_RESUME_MAX_GAP) {
                const snapshot = yield* loadSnapshot;
                return Stream.concat(
                  Stream.make({ kind: "snapshot" as const, snapshot }),
                  synchronizedThenLive,
                );
              }
              const catchUpStream = coalesceShellStream(
                // Replay only through the head captured above. Newer events
                // are already covered by the live subscription, so this bound
                // cannot chase a moving event-store head or grow the live
                // buffer indefinitely while waiting for an empty page.
                orchestrationEngine.readEvents(afterSequence, replayGap),
              ).pipe(
                Stream.mapError(
                  (cause) =>
                    new OrchestrationGetSnapshotError({
                      message: "Failed to replay orchestration shell events",
                      cause,
                    }),
                ),
              );
              return Stream.concat(catchUpStream, synchronizedThenLive);
            }

            const snapshot = yield* loadSnapshot;
            return Stream.concat(
              Stream.make({
                kind: "snapshot" as const,
                snapshot,
              }),
              synchronizedThenLive,
            );
          }),
          { "rpc.aggregate": "orchestration" },
        ),
      [ORCHESTRATION_WS_METHODS.getArchivedShellSnapshot]: (_input) =>
        observeRpcEffect(
          ORCHESTRATION_WS_METHODS.getArchivedShellSnapshot,
          projectionSnapshotQuery.getArchivedShellSnapshot().pipe(
            Effect.tapError((cause) =>
              Effect.logError("orchestration archived shell snapshot load failed", { cause }),
            ),
            Effect.mapError(
              (cause) =>
                new OrchestrationGetSnapshotError({
                  message: "Failed to load archived orchestration shell snapshot",
                  cause,
                }),
            ),
          ),
          { "rpc.aggregate": "orchestration" },
        ),
      [ORCHESTRATION_WS_METHODS.deleteArchivedThreads]: (input) =>
        observeRpcEffect(
          ORCHESTRATION_WS_METHODS.deleteArchivedThreads,
          ("threadIds" in input
            ? deleteArchivedThreads(input.threadIds, {
                archiveSnapshotSequence: input.snapshotSequence,
              })
            : projectionSnapshotQuery.getArchivedShellSnapshot().pipe(
                Effect.flatMap((snapshot) =>
                  deleteArchivedThreads(
                    snapshot.threads.flatMap((thread) =>
                      thread.archivedAt !== null &&
                      Date.parse(thread.archivedAt) <= Date.parse(input.archivedBefore)
                        ? [thread.id]
                        : [],
                    ),
                    { archivedBefore: input.archivedBefore },
                  ),
                ),
              )
          ).pipe(
            Effect.provideService(
              OrchestrationEngine.OrchestrationEngineService,
              orchestrationEngine,
            ),
            Effect.provideService(Crypto.Crypto, crypto),
            Effect.tapError((cause) =>
              Effect.logError("archived thread cleanup failed", { cause }),
            ),
            Effect.mapError(
              (cause) =>
                new OrchestrationDispatchCommandError({
                  message: "Failed to delete archived chats",
                  cause,
                }),
            ),
          ),
          { "rpc.aggregate": "orchestration" },
        ),
      [ORCHESTRATION_WS_METHODS.resumePausedThreads]: (input) =>
        observeRpcEffect(
          ORCHESTRATION_WS_METHODS.resumePausedThreads,
          pausedThreadResumer.resume(input),
          { "rpc.aggregate": "orchestration" },
        ),
      [ORCHESTRATION_WS_METHODS.stopResumingThreads]: () =>
        observeRpcEffect(ORCHESTRATION_WS_METHODS.stopResumingThreads, pausedThreadResumer.stop, {
          "rpc.aggregate": "orchestration",
        }),
      [ORCHESTRATION_WS_METHODS.subscribeThread]: (input) =>
        observeRpcStreamEffect(
          ORCHESTRATION_WS_METHODS.subscribeThread,
          Effect.gen(function* () {
            yield* Effect.acquireRelease(
              threadSubscriptionRegistry.acquireDetail(input.threadId),
              threadSubscriptionRegistry.release,
            );
            const isThisThreadDetailEvent = (event: OrchestrationEvent) =>
              event.aggregateKind === "thread" &&
              event.aggregateId === input.threadId &&
              isThreadDetailEvent(event);

            const liveStream = orchestrationEngine.streamDomainEvents.pipe(
              Stream.filter(isThisThreadDetailEvent),
              Stream.map((event) => ({
                kind: "event" as const,
                event: projectActivityEvent(event),
              })),
            );

            // Attach live delivery before reading either replay or snapshot state.
            // Otherwise an event published while the snapshot is loading is lost.
            const liveBuffer = yield* ProjectionLiveBuffer.make<OrchestrationThreadStreamItem>({
              capacity: PROJECTION_LIVE_BUFFER_CAPACITY,
              resyncItem: { kind: "resync-required" },
            });
            yield* Effect.forkScoped(liveStream.pipe(Stream.runForEach(liveBuffer.offer)));
            const bufferedLiveStream = coalesceThreadStream(liveBuffer.stream);
            const synchronizedThenLive =
              input.requestCompletionMarker === true
                ? Stream.concat(
                    Stream.fromEffect(
                      liveBuffer
                        .offer({ kind: "synchronized" })
                        .pipe(
                          Effect.andThen(liveBuffer.takeAll),
                          Effect.map(coalesceThreadStreamItems),
                        ),
                    ).pipe(Stream.flatMap((items) => Stream.fromIterable(items))),
                    bufferedLiveStream,
                  )
                : bufferedLiveStream;

            // When the client already loaded the snapshot over HTTP it passes
            // that snapshot's sequence, and we resume the live subscription by
            // replaying persisted events after it instead of re-sending the
            // (potentially multi-KB) snapshot frame over the socket.
            //
            // The live PubSub subscription must be attached *before* draining
            // the catch-up replay, otherwise events published during the replay
            // window are dropped (they are past the persisted tail the replay
            // read, but the live stream is not yet subscribed). So fork the
            // live stream into a buffer bound to this stream's scope, then emit
            // catch-up followed by the buffered/ongoing live events. Overlapping
            // events are deduped by sequence on the client.
            //
            // The catch-up read is THREAD-scoped: it reads only this thread's
            // persisted events after the cursor (via the per-stream index),
            // rather than the global range. The old global scan meant any
            // thread not continuously viewed blew a global-sequence gap cap
            // within minutes of wall-clock drift and fell through to a full
            // uncompressed snapshot — even when the thread itself was idle.
            // Now an idle thread replays ~0 events regardless of global drift,
            // and only a thread that has itself produced more than
            // THREAD_RESUME_MAX_EVENTS new events falls back to a snapshot.
            // Reading one past the cap detects that overflow; the read is
            // bounded so a stale cursor can never decode an unbounded range.
            // A cursor ahead of the authoritative head is invalid, so it also
            // resets from a fresh snapshot (like subscribeShell above).
            if (input.afterSequence !== undefined) {
              const afterSequence = input.afterSequence;
              const headSequence = yield* orchestrationEngine.latestSequence;
              if (afterSequence <= headSequence) {
                const threadCatchUpEvents = yield* Stream.runCollect(
                  orchestrationEngine.readThreadEvents(
                    input.threadId,
                    afterSequence,
                    THREAD_RESUME_MAX_EVENTS + 1,
                    headSequence,
                  ),
                ).pipe(
                  Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
                  Effect.mapError(
                    (cause) =>
                      new OrchestrationGetSnapshotError({
                        message: `Failed to replay thread ${input.threadId} events`,
                        cause,
                      }),
                  ),
                );
                if (threadCatchUpEvents.length <= THREAD_RESUME_MAX_EVENTS) {
                  const catchUpStream = Stream.fromIterable(
                    threadCatchUpEvents.filter(isThisThreadDetailEvent).map((event) => ({
                      kind: "event" as const,
                      event: projectActivityEvent(event),
                    })),
                  );
                  return Stream.concat(catchUpStream, synchronizedThenLive);
                }
                // This one thread has more than the cap of new events: a fresh
                // snapshot is cheaper than replaying them one at a time.
              }
              // Cursor ahead of authoritative state (or thread gap too large):
              // fall through to the snapshot path so the client converges from
              // a fresh thread detail instead of an unbounded replay.
            }

            const snapshot = yield* projectionSnapshotQuery
              .getThreadDetailSnapshot(input.threadId)
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestrationGetSnapshotError({
                      message: `Failed to load thread ${input.threadId}`,
                      cause,
                    }),
                ),
              );

            if (Option.isNone(snapshot)) {
              return yield* new OrchestrationGetSnapshotError({
                message: `Thread ${input.threadId} was not found`,
                cause: input.threadId,
              });
            }

            return Stream.concat(
              Stream.make({
                kind: "snapshot" as const,
                snapshot: projectThreadDetailSnapshot(snapshot.value),
              }),
              synchronizedThenLive,
            );
          }),
          { "rpc.aggregate": "orchestration" },
        ),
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
          serverSettings
            .updateSettings(patch)
            .pipe(Effect.map(ServerSettings.redactServerSettingsForClient)),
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
      [WS_METHODS.sourceControlLookupRepository]: (input) =>
        observeRpcEffect(
          WS_METHODS.sourceControlLookupRepository,
          sourceControlRepositories.lookupRepository(input),
          {
            "rpc.aggregate": "source-control",
          },
        ),
      [WS_METHODS.sourceControlCloneRepository]: (input) =>
        observeRpcEffect(
          WS_METHODS.sourceControlCloneRepository,
          sourceControlRepositories.cloneRepository(input),
          {
            "rpc.aggregate": "source-control",
          },
        ),
      [WS_METHODS.sourceControlPublishRepository]: (input) =>
        observeRpcEffect(
          WS_METHODS.sourceControlPublishRepository,
          sourceControlRepositories
            .publishRepository(input)
            .pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
          {
            "rpc.aggregate": "source-control",
          },
        ),
      [WS_METHODS.projectsSearchEntries]: (input) =>
        observeRpcEffect(
          WS_METHODS.projectsSearchEntries,
          workspaceEntries.search(input).pipe(
            Effect.mapError(
              (cause) =>
                new ProjectSearchEntriesError({
                  cwd: input.cwd,
                  queryLength: input.query.length,
                  limit: input.limit,
                  ...projectEntriesFailureContext(cause),
                  cause,
                }),
            ),
          ),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.projectsSearchContents]: (input) =>
        observeRpcEffect(
          WS_METHODS.projectsSearchContents,
          workspaceEntries.searchContents(input).pipe(
            Effect.mapError(
              (cause) =>
                new ProjectSearchContentsError({
                  cwd: input.cwd,
                  queryLength: input.query.length,
                  limit: input.limit,
                  ...projectEntriesFailureContext(cause),
                  cause,
                }),
            ),
          ),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.projectsCheckWorkspaceRoot]: (input) =>
        observeRpcEffect(
          WS_METHODS.projectsCheckWorkspaceRoot,
          Effect.gen(function* () {
            const project = yield* projectionSnapshotQuery
              .getProjectShellById(input.projectId)
              .pipe(
                Effect.mapError(
                  (cause) => new ProjectCheckWorkspaceRootError({ detail: cause.message }),
                ),
              );
            if (Option.isNone(project)) {
              return yield* new ProjectCheckWorkspaceRootError({
                detail: `Unknown project: ${input.projectId}`,
              });
            }
            const exists = yield* workspaceEntries
              .rootExists(project.value.workspaceRoot)
              .pipe(
                Effect.mapError(
                  (cause) => new ProjectCheckWorkspaceRootError({ detail: cause.message }),
                ),
              );
            return { workspaceRoot: project.value.workspaceRoot, exists };
          }),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.projectsCheckFolderRemoval]: (input) =>
        observeRpcEffect(
          WS_METHODS.projectsCheckFolderRemoval,
          checkFolderRemoval(input.projectId).pipe(Effect.map(({ check }) => check)),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.projectsRemoveWithFolder]: (input) =>
        observeRpcEffect(
          WS_METHODS.projectsRemoveWithFolder,
          Effect.gen(function* () {
            const { check } = yield* checkFolderRemoval(input.projectId);
            // Checked again here: a client's earlier answer proves nothing.
            if (!check.removable) {
              return yield* new ProjectFolderRemovalError({
                detail: check.reason ?? "This folder can't be moved.",
              });
            }
            // The project goes first, so its chats stop using the folder.
            yield* serverCommandId("project-remove-with-folder").pipe(
              Effect.flatMap((commandId) =>
                dispatchNormalizedCommand({
                  type: "project.delete",
                  commandId,
                  projectId: input.projectId,
                  force: true,
                }),
              ),
              Effect.mapError((cause) => new ProjectFolderRemovalError({ detail: cause.message })),
            );
            return yield* projectFolderRemoval.moveToTrash(check.workspaceRoot);
          }),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.projectsListEntries]: (input) =>
        observeRpcEffect(
          WS_METHODS.projectsListEntries,
          workspaceEntries.list(input).pipe(
            Effect.mapError(
              (cause) =>
                new ProjectListEntriesError({
                  ...input,
                  ...projectEntriesFailureContext(cause),
                  cause,
                }),
            ),
          ),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.projectsReadFile]: (input) =>
        observeRpcEffect(
          WS_METHODS.projectsReadFile,
          workspaceFileSystem.readFile(input).pipe(
            Effect.mapError(
              (cause) =>
                new ProjectReadFileError({
                  ...input,
                  ...projectFileFailureContext(cause),
                  cause,
                }),
            ),
          ),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.projectsWriteFile]: (input) =>
        observeRpcEffect(
          WS_METHODS.projectsWriteFile,
          workspaceFileSystem.writeFile(input).pipe(
            Effect.mapError(
              (cause) =>
                new ProjectWriteFileError({
                  cwd: input.cwd,
                  relativePath: input.relativePath,
                  ...projectFileFailureContext(cause),
                  cause,
                }),
            ),
          ),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.projectsCreateDirectory]: (input) =>
        observeRpcEffect(
          WS_METHODS.projectsCreateDirectory,
          workspaceFileSystem.createDirectory(input).pipe(
            Effect.mapError(
              (cause) =>
                new ProjectCreateDirectoryError({
                  cwd: input.cwd,
                  relativePath: input.relativePath,
                  ...projectFileFailureContext(cause),
                  cause,
                }),
            ),
          ),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.projectsRenameEntry]: (input) =>
        observeRpcEffect(
          WS_METHODS.projectsRenameEntry,
          workspaceFileSystem.renameEntry(input).pipe(
            Effect.mapError(
              (cause) =>
                new ProjectRenameEntryError({
                  cwd: input.cwd,
                  relativePath:
                    "relativePath" in cause && typeof cause.relativePath === "string"
                      ? cause.relativePath
                      : input.fromRelativePath,
                  fromRelativePath: input.fromRelativePath,
                  toRelativePath: input.toRelativePath,
                  ...projectFileFailureContext(cause),
                  cause,
                }),
            ),
          ),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.projectsDeleteEntry]: (input) =>
        observeRpcEffect(
          WS_METHODS.projectsDeleteEntry,
          workspaceFileSystem.deleteEntry(input).pipe(
            Effect.mapError(
              (cause) =>
                new ProjectDeleteEntryError({
                  cwd: input.cwd,
                  relativePath: input.relativePath,
                  ...projectFileFailureContext(cause),
                  cause,
                }),
            ),
          ),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.shellOpenInEditor]: (input) =>
        observeRpcEffect(WS_METHODS.shellOpenInEditor, externalLauncher.launchEditor(input), {
          "rpc.aggregate": "workspace",
        }),
      [WS_METHODS.shellInspectExecutable]: ({ path: targetPath }) =>
        Effect.promise(() =>
          executableConfirmations.inspect(expandHostHomePath(targetPath, NodeOS.homedir())),
        ),
      [WS_METHODS.shellRunExecutable]: ({ confirmationId, fileName }) =>
        Effect.tryPromise({
          try: () => executableConfirmations.run(confirmationId, fileName),
          catch: (cause) =>
            new RunExecutableError({
              message:
                cause instanceof Error ? cause.message : "The host could not launch the file.",
            }),
        }),
      [WS_METHODS.codeGitBlame]: (input) =>
        observeRpcEffect(WS_METHODS.codeGitBlame, codeGitService.blameFile(input), {
          "rpc.aggregate": "code",
        }),
      [WS_METHODS.codeGitFileHistory]: (input) =>
        observeRpcEffect(WS_METHODS.codeGitFileHistory, codeGitService.fileHistory(input), {
          "rpc.aggregate": "code",
        }),
      [WS_METHODS.codeGitRevisionDiff]: (input) =>
        observeRpcEffect(WS_METHODS.codeGitRevisionDiff, codeGitService.revisionDiff(input), {
          "rpc.aggregate": "code",
        }),
      [WS_METHODS.codeGitWorkingDiffMarkers]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeGitWorkingDiffMarkers,
          codeGitService.workingDiffMarkers(input),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeLspStatus]: (input) =>
        observeRpcEffect(WS_METHODS.codeLspStatus, codeLspService.status(input), {
          "rpc.aggregate": "code",
        }),
      [WS_METHODS.codeLspSyncDocument]: (input) =>
        observeRpcEffect(WS_METHODS.codeLspSyncDocument, codeLspService.syncDocument(input), {
          "rpc.aggregate": "code",
        }),
      [WS_METHODS.codeLspComplete]: (input) =>
        observeRpcEffect(WS_METHODS.codeLspComplete, codeLspService.complete(input), {
          "rpc.aggregate": "code",
        }),
      [WS_METHODS.codeLspHover]: (input) =>
        observeRpcEffect(WS_METHODS.codeLspHover, codeLspService.hover(input), {
          "rpc.aggregate": "code",
        }),
      [WS_METHODS.codeLspDefinition]: (input) =>
        observeRpcEffect(WS_METHODS.codeLspDefinition, codeLspService.definition(input), {
          "rpc.aggregate": "code",
        }),
      [WS_METHODS.codeDebugDetectConfigs]: (input) =>
        observeRpcEffect(WS_METHODS.codeDebugDetectConfigs, codeDebugService.detectConfigs(input), {
          "rpc.aggregate": "code",
        }),
      [WS_METHODS.codeDebugStart]: (input) =>
        observeRpcEffect(WS_METHODS.codeDebugStart, codeDebugService.start(input), {
          "rpc.aggregate": "code",
        }),
      [WS_METHODS.codeDebugControl]: (input) =>
        observeRpcEffect(WS_METHODS.codeDebugControl, codeDebugService.control(input), {
          "rpc.aggregate": "code",
        }),
      [WS_METHODS.codeDebugSetBreakpoints]: (input) =>
        observeRpcEffect(
          WS_METHODS.codeDebugSetBreakpoints,
          codeDebugService.setBreakpoints(input),
          { "rpc.aggregate": "code" },
        ),
      [WS_METHODS.codeDebugEvaluate]: (input) =>
        observeRpcEffect(WS_METHODS.codeDebugEvaluate, codeDebugService.evaluate(input), {
          "rpc.aggregate": "code",
        }),
      [WS_METHODS.codeDebugGetState]: (input) =>
        observeRpcEffect(WS_METHODS.codeDebugGetState, codeDebugService.getState(input), {
          "rpc.aggregate": "code",
        }),
      [WS_METHODS.filesystemBrowse]: (input) =>
        observeRpcEffect(
          WS_METHODS.filesystemBrowse,
          workspaceEntries.browse(input).pipe(
            Effect.mapError(
              (cause) =>
                new FilesystemBrowseError({
                  ...input,
                  ...filesystemBrowseFailureContext(cause),
                  cause,
                }),
            ),
          ),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.filesystemPathsExist]: (input) =>
        observeRpcEffect(
          WS_METHODS.filesystemPathsExist,
          classifyHostPaths(input.paths).pipe(Effect.map((entries) => ({ entries }))),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.assetsCreateUrl]: (input) =>
        observeRpcEffect(
          WS_METHODS.assetsCreateUrl,
          Effect.gen(function* () {
            if (
              input.resource._tag === "artifact-revision" ||
              input.resource._tag === "artifact-icon"
            ) {
              const artifactResource = input.resource;
              const detail = yield* threadArtifacts
                .get({
                  threadId: artifactResource.threadId,
                  artifactId: artifactResource.artifactId,
                })
                .pipe(
                  Effect.mapError(
                    () =>
                      new AssetWorkspaceContextNotFoundError({
                        resource: artifactResource,
                      }),
                  ),
                );
              if (
                !detail.revisions.some(
                  (revision) => revision.revision === artifactResource.revision,
                )
              ) {
                return yield* new AssetWorkspaceContextNotFoundError({
                  resource: artifactResource,
                });
              }
              return yield* issueAssetUrl({ resource: artifactResource });
            }
            if (input.resource._tag === "thread-file") {
              const homeDirectory = NodeOS.homedir();
              const fileResource = {
                ...input.resource,
                path: expandHostHomePath(input.resource.path, homeDirectory),
              };
              const fileThread = yield* projectionSnapshotQuery
                .getThreadShellById(fileResource.threadId)
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new AssetWorkspaceContextResolutionError({
                        resource: fileResource,
                        cause,
                      }),
                  ),
                );
              if (Option.isNone(fileThread)) {
                return yield* new AssetWorkspaceContextNotFoundError({
                  resource: fileResource,
                });
              }
              const sourceActivityId = fileResource.sourceActivityId;
              if (sourceActivityId && projectionSnapshotQuery.getThreadAssetSource) {
                const { activity } = yield* projectionSnapshotQuery
                  .getThreadAssetSource(fileResource.threadId, { activityId: sourceActivityId })
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new AssetWorkspaceContextResolutionError({
                          resource: fileResource,
                          cause,
                        }),
                    ),
                  );
                if (
                  activity &&
                  activityAuthorizesExternalFilePath(activity, fileResource.path, path)
                ) {
                  return yield* issueAssetUrl({ resource: fileResource, threadNamesFile: true });
                }
              }
              const messages = yield* (
                projectionSnapshotQuery.listThreadAssistantMessagesMentioning?.(
                  fileResource.threadId,
                  threadFileMentionTerms(fileResource.path),
                ) ?? Effect.succeed([])
              ).pipe(
                Effect.mapError(
                  (cause) =>
                    new AssetWorkspaceContextResolutionError({
                      resource: fileResource,
                      cause,
                    }),
                ),
              );
              return yield* issueAssetUrl({
                resource: fileResource,
                threadNamesFile: messages.some((message) =>
                  messageAuthorizesExternalFilePath(message, fileResource.path, homeDirectory),
                ),
              });
            }
            if (input.resource._tag !== "workspace-file") {
              return yield* issueAssetUrl({ resource: input.resource });
            }
            const workspaceResource = input.resource;
            const thread = yield* projectionSnapshotQuery
              .getThreadShellById(workspaceResource.threadId)
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new AssetWorkspaceContextResolutionError({
                      resource: workspaceResource,
                      cause,
                    }),
                ),
              );
            if (Option.isNone(thread)) {
              return yield* new AssetWorkspaceContextNotFoundError({
                resource: workspaceResource,
              });
            }
            const project = yield* projectionSnapshotQuery
              .getProjectShellById(thread.value.projectId)
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new AssetWorkspaceContextResolutionError({
                      resource: workspaceResource,
                      cause,
                    }),
                ),
              );
            if (Option.isNone(project)) {
              return yield* new AssetWorkspaceContextNotFoundError({
                resource: workspaceResource,
              });
            }
            const allowExternalExactImage =
              workspaceResource.sourceActivityId || workspaceResource.sourceMessageId
                ? yield* (
                    projectionSnapshotQuery.getThreadAssetSource
                      ? projectionSnapshotQuery.getThreadAssetSource(workspaceResource.threadId, {
                          ...(workspaceResource.sourceActivityId
                            ? { activityId: workspaceResource.sourceActivityId }
                            : {}),
                          ...(workspaceResource.sourceMessageId
                            ? { messageId: workspaceResource.sourceMessageId }
                            : {}),
                        })
                      : projectionSnapshotQuery
                          .getThreadDetailById(workspaceResource.threadId)
                          .pipe(
                            Effect.map((detail) => ({
                              activity: Option.isSome(detail)
                                ? (detail.value.activities.find(
                                    (activity) =>
                                      activity.id === workspaceResource.sourceActivityId,
                                  ) ?? null)
                                : null,
                              message: Option.isSome(detail)
                                ? (detail.value.messages.find(
                                    (message) => message.id === workspaceResource.sourceMessageId,
                                  ) ?? null)
                                : null,
                            })),
                          )
                  ).pipe(
                    Effect.mapError(
                      (cause) =>
                        new AssetWorkspaceContextResolutionError({
                          resource: workspaceResource,
                          cause,
                        }),
                    ),
                    Effect.map((source) => {
                      const sourceActivity = source.activity;
                      if (
                        sourceActivity &&
                        activityAuthorizesExternalImagePath(sourceActivity, workspaceResource.path)
                      ) {
                        return true;
                      }
                      const sourceMessage = source.message;
                      return sourceMessage
                        ? messageAuthorizesExternalImagePath(
                            sourceMessage,
                            workspaceResource.path,
                            NodeOS.homedir(),
                          )
                        : false;
                    }),
                  )
                : false;
            return yield* issueAssetUrl({
              resource: workspaceResource,
              workspaceRoot: thread.value.worktreePath ?? project.value.workspaceRoot,
              allowExternalExactImage,
            });
          }),
          { "rpc.aggregate": "workspace" },
        ),
      [WS_METHODS.threadArtifactsList]: (input) =>
        observeRpcEffect(
          WS_METHODS.threadArtifactsList,
          Effect.gen(function* () {
            const artifactThreadId = yield* resolveOwningThreadIdWith(
              projectionSnapshotQuery,
              input.threadId,
            );
            return yield* threadArtifacts.list({ ...input, threadId: artifactThreadId });
          }),
          {
            "rpc.aggregate": "artifacts",
          },
        ),
      [WS_METHODS.threadArtifactsGet]: (input) =>
        observeRpcEffect(
          WS_METHODS.threadArtifactsGet,
          Effect.gen(function* () {
            const artifactThreadId = yield* resolveOwningThreadIdWith(
              projectionSnapshotQuery,
              input.threadId,
            );
            return yield* threadArtifacts.get({ ...input, threadId: artifactThreadId });
          }),
          {
            "rpc.aggregate": "artifacts",
          },
        ),
      [WS_METHODS.threadArtifactsRequest]: (input) =>
        observeRpcEffect(
          WS_METHODS.threadArtifactsRequest,
          Effect.gen(function* () {
            const thread = yield* projectionSnapshotQuery.getThreadShellById(input.threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new ThreadArtifactStorageError({
                    operation: "loading the owning thread",
                    cause,
                  }),
              ),
            );
            if (Option.isNone(thread)) {
              return yield* new ThreadArtifactNotFoundError({ threadId: input.threadId });
            }
            const artifactThreadId = yield* resolveOwningThreadIdWith(
              projectionSnapshotQuery,
              input.threadId,
            );
            const detail = yield* threadArtifacts.createPendingRequest({
              ...input,
              threadId: artifactThreadId,
            });
            const createdAt = yield* nowIso;
            const prompt = buildArtifactCreateRequestPrompt({
              artifactId: detail.artifact.artifactId,
              key: detail.artifact.key,
              description: input.description,
              requestedTitle: detail.artifact.pendingRequest?.requestedTitle ?? null,
            });
            yield* Effect.gen(function* () {
              if (thread.value.interactionMode === "plan") {
                yield* dispatchNormalizedCommand({
                  type: "thread.interaction-mode.set",
                  commandId: yield* serverCommandId("artifact-request-interaction-mode"),
                  threadId: input.threadId,
                  interactionMode: "default",
                  createdAt,
                });
              }
              const commandId = yield* serverCommandId("artifact-request-turn-start");
              const messageId = MessageId.make(yield* randomUUID);
              yield* dispatchNormalizedCommand({
                type: "thread.turn.start",
                commandId,
                threadId: input.threadId,
                message: {
                  messageId,
                  role: "user",
                  text: prompt,
                  attachments: [],
                },
                modelSelection: thread.value.modelSelection,
                runtimeMode: thread.value.runtimeMode,
                interactionMode:
                  thread.value.interactionMode === "plan"
                    ? "default"
                    : thread.value.interactionMode,
                createdAt,
              });
            }).pipe(
              Effect.catch((cause) =>
                threadArtifacts
                  .cancelPendingRequest({
                    threadId: artifactThreadId,
                    artifactId: detail.artifact.artifactId,
                  })
                  .pipe(
                    Effect.ignore(),
                    Effect.andThen(
                      Effect.fail(
                        new ThreadArtifactStorageError({
                          operation: "starting the artifact request turn",
                          cause,
                        }),
                      ),
                    ),
                  ),
              ),
            );
            return detail;
          }),
          { "rpc.aggregate": "artifacts" },
        ),
      [WS_METHODS.threadArtifactsRequestRevision]: (input) =>
        observeRpcEffect(
          WS_METHODS.threadArtifactsRequestRevision,
          Effect.gen(function* () {
            const thread = yield* projectionSnapshotQuery.getThreadShellById(input.threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new ThreadArtifactStorageError({
                    operation: "loading the owning thread",
                    cause,
                  }),
              ),
            );
            if (Option.isNone(thread)) {
              return yield* new ThreadArtifactNotFoundError({ threadId: input.threadId });
            }
            const artifactThreadId = yield* resolveOwningThreadIdWith(
              projectionSnapshotQuery,
              input.threadId,
            );
            const priorPending = yield* threadArtifacts
              .get({ threadId: artifactThreadId, artifactId: input.artifactId })
              .pipe(
                Effect.map((existing) => existing.artifact.pendingRequest ?? null),
                Effect.orElseSucceed(() => null),
              );
            const detail = yield* threadArtifacts.createRevisionRequest({
              ...input,
              threadId: artifactThreadId,
            });
            const createdAt = yield* nowIso;
            const prompt = buildArtifactRevisionRequestPrompt({
              artifactId: detail.artifact.artifactId,
              key: detail.artifact.key,
              currentTitle: detail.artifact.title,
              currentRevision: detail.artifact.currentRevision,
              kind: detail.artifact.kind,
              description: input.description,
              requestedTitle: detail.artifact.pendingRequest?.requestedTitle ?? null,
            });
            yield* Effect.gen(function* () {
              if (thread.value.interactionMode === "plan") {
                yield* dispatchNormalizedCommand({
                  type: "thread.interaction-mode.set",
                  commandId: yield* serverCommandId("artifact-revision-interaction-mode"),
                  threadId: input.threadId,
                  interactionMode: "default",
                  createdAt,
                });
              }
              const commandId = yield* serverCommandId("artifact-revision-turn-start");
              const messageId = MessageId.make(yield* randomUUID);
              yield* dispatchNormalizedCommand({
                type: "thread.turn.start",
                commandId,
                threadId: input.threadId,
                message: {
                  messageId,
                  role: "user",
                  text: prompt,
                  attachments: [],
                },
                modelSelection: thread.value.modelSelection,
                runtimeMode: thread.value.runtimeMode,
                interactionMode:
                  thread.value.interactionMode === "plan"
                    ? "default"
                    : thread.value.interactionMode,
                createdAt,
              });
            }).pipe(
              Effect.catch((cause) => {
                const rollback =
                  priorPending?.kind === "revise"
                    ? threadArtifacts
                        .createRevisionRequest({
                          threadId: artifactThreadId,
                          artifactId: detail.artifact.artifactId,
                          description: priorPending.prompt,
                          ...(priorPending.requestedTitle !== null
                            ? { title: priorPending.requestedTitle }
                            : {}),
                        })
                        .pipe(Effect.asVoid)
                    : threadArtifacts
                        .cancelPendingRequest({
                          threadId: artifactThreadId,
                          artifactId: detail.artifact.artifactId,
                        })
                        .pipe(Effect.asVoid);
                return rollback.pipe(
                  Effect.ignore(),
                  Effect.andThen(
                    Effect.fail(
                      new ThreadArtifactStorageError({
                        operation: "starting the artifact revision turn",
                        cause,
                      }),
                    ),
                  ),
                );
              }),
            );
            return detail;
          }),
          { "rpc.aggregate": "artifacts" },
        ),
      [WS_METHODS.threadArtifactsCancelRequest]: (input) =>
        observeRpcEffect(
          WS_METHODS.threadArtifactsCancelRequest,
          Effect.gen(function* () {
            const artifactThreadId = yield* resolveOwningThreadIdWith(
              projectionSnapshotQuery,
              input.threadId,
            );
            return yield* threadArtifacts.cancelPendingRequest({
              ...input,
              threadId: artifactThreadId,
            });
          }),
          { "rpc.aggregate": "artifacts" },
        ),
      [WS_METHODS.threadArtifactsArchive]: (input) =>
        observeRpcEffect(
          WS_METHODS.threadArtifactsArchive,
          Effect.gen(function* () {
            const artifactThreadId = yield* resolveOwningThreadIdWith(
              projectionSnapshotQuery,
              input.threadId,
            );
            return yield* threadArtifacts.setArchived({
              ...input,
              threadId: artifactThreadId,
              archived: true,
            });
          }),
          { "rpc.aggregate": "artifacts" },
        ),
      [WS_METHODS.threadArtifactsRestore]: (input) =>
        observeRpcEffect(
          WS_METHODS.threadArtifactsRestore,
          Effect.gen(function* () {
            const artifactThreadId = yield* resolveOwningThreadIdWith(
              projectionSnapshotQuery,
              input.threadId,
            );
            return yield* threadArtifacts.setArchived({
              ...input,
              threadId: artifactThreadId,
              archived: false,
            });
          }),
          { "rpc.aggregate": "artifacts" },
        ),
      [WS_METHODS.threadArtifactsDelete]: (input) =>
        observeRpcEffect(
          WS_METHODS.threadArtifactsDelete,
          Effect.gen(function* () {
            const artifactThreadId = yield* resolveOwningThreadIdWith(
              projectionSnapshotQuery,
              input.threadId,
            );
            return yield* threadArtifacts.deleteArtifact({
              ...input,
              threadId: artifactThreadId,
            });
          }),
          {
            "rpc.aggregate": "artifacts",
          },
        ),
      [WS_METHODS.threadArtifactsSubscribe]: (input) =>
        observeRpcStream(
          WS_METHODS.threadArtifactsSubscribe,
          Stream.unwrap(
            resolveOwningThreadIdWith(projectionSnapshotQuery, input.threadId).pipe(
              Effect.map((artifactThreadId) =>
                threadArtifacts.subscribe({ ...input, threadId: artifactThreadId }),
              ),
            ),
          ),
          {
            "rpc.aggregate": "artifacts",
          },
        ),
      [WS_METHODS.subscribeVcsStatus]: (input) =>
        observeRpcStream(
          WS_METHODS.subscribeVcsStatus,
          vcsStatusBroadcaster.streamStatus(input, {
            automaticRemoteRefreshInterval: automaticGitFetchInterval,
          }),
          {
            "rpc.aggregate": "vcs",
          },
        ),
      [WS_METHODS.vcsRefreshStatus]: (input) =>
        observeRpcEffect(
          WS_METHODS.vcsRefreshStatus,
          vcsStatusBroadcaster.refreshStatus(input.cwd),
          {
            "rpc.aggregate": "vcs",
          },
        ),
      [WS_METHODS.vcsPull]: (input) =>
        observeRpcEffect(
          WS_METHODS.vcsPull,
          gitWorkflow.pullCurrentBranch(input.cwd).pipe(
            Effect.matchCauseEffect({
              onFailure: (cause) => Effect.failCause(cause),
              onSuccess: (result) =>
                refreshGitStatus(input.cwd).pipe(Effect.ignore({ log: true }), Effect.as(result)),
            }),
          ),
          { "rpc.aggregate": "git" },
        ),
      [WS_METHODS.gitRunStackedAction]: (input) =>
        observeRpcStream(
          WS_METHODS.gitRunStackedAction,
          Stream.callback<GitActionProgressEvent, GitManagerServiceError>((queue) =>
            gitWorkflow
              .runStackedAction(input, {
                actionId: input.actionId,
                progressReporter: {
                  publish: (event) => Queue.offer(queue, event).pipe(Effect.asVoid),
                },
              })
              .pipe(
                Effect.matchCauseEffect({
                  onFailure: (cause) => Queue.failCause(queue, cause),
                  onSuccess: () =>
                    refreshGitStatus(input.cwd).pipe(
                      Effect.andThen(Queue.end(queue).pipe(Effect.asVoid)),
                    ),
                }),
              ),
          ),
          { "rpc.aggregate": "vcs" },
        ),
      [WS_METHODS.gitResolvePullRequest]: (input) =>
        observeRpcEffect(WS_METHODS.gitResolvePullRequest, gitWorkflow.resolvePullRequest(input), {
          "rpc.aggregate": "git",
        }),
      [WS_METHODS.gitPreparePullRequestThread]: (input) =>
        observeRpcEffect(
          WS_METHODS.gitPreparePullRequestThread,
          gitWorkflow
            .preparePullRequestThread(input)
            .pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
          { "rpc.aggregate": "git" },
        ),
      [WS_METHODS.vcsListRefs]: (input) =>
        observeRpcEffect(WS_METHODS.vcsListRefs, gitWorkflow.listRefs(input), {
          "rpc.aggregate": "vcs",
        }),
      [WS_METHODS.vcsCreateWorktree]: (input) =>
        observeRpcEffect(
          WS_METHODS.vcsCreateWorktree,
          gitWorkflow.createWorktree(input).pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
          { "rpc.aggregate": "vcs" },
        ),
      [WS_METHODS.vcsRemoveWorktree]: (input) =>
        observeRpcEffect(
          WS_METHODS.vcsRemoveWorktree,
          gitWorkflow.removeWorktree(input).pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
          { "rpc.aggregate": "vcs" },
        ),
      [WS_METHODS.vcsCreateRef]: (input) =>
        observeRpcEffect(
          WS_METHODS.vcsCreateRef,
          gitWorkflow.createRef(input).pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
          { "rpc.aggregate": "vcs" },
        ),
      [WS_METHODS.vcsSwitchRef]: (input) =>
        observeRpcEffect(
          WS_METHODS.vcsSwitchRef,
          gitWorkflow.switchRef(input).pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
          { "rpc.aggregate": "vcs" },
        ),
      [WS_METHODS.vcsDiscardFile]: (input) =>
        observeRpcEffect(
          WS_METHODS.vcsDiscardFile,
          gitWorkflow
            .discardFile(input)
            .pipe(
              Effect.tap(() =>
                Effect.all(
                  [
                    refreshGitStatus(input.cwd).pipe(Effect.ignore({ log: true })),
                    workspaceEntries.refresh(input.cwd).pipe(Effect.ignore({ log: true })),
                  ],
                  { discard: true },
                ),
              ),
            ),
          { "rpc.aggregate": "vcs" },
        ),
      [WS_METHODS.vcsInit]: (input) =>
        observeRpcEffect(
          WS_METHODS.vcsInit,
          vcsProvisioning.initRepository(input).pipe(Effect.tap(() => refreshGitStatus(input.cwd))),
          { "rpc.aggregate": "vcs" },
        ),
      [WS_METHODS.reviewGetDiffPreview]: (input) =>
        observeRpcEffect(WS_METHODS.reviewGetDiffPreview, review.getDiffPreview(input), {
          "rpc.aggregate": "review",
        }),
      [WS_METHODS.terminalOpen]: (input) =>
        observeRpcEffect(WS_METHODS.terminalOpen, terminalManager.open(input), {
          "rpc.aggregate": "terminal",
        }),
      [WS_METHODS.terminalAttach]: (input) =>
        observeRpcStream(
          WS_METHODS.terminalAttach,
          Stream.unwrap(
            Effect.gen(function* () {
              const buffer = yield* ByteBoundedResyncBuffer.make<TerminalAttachStreamItem>({
                maxBytes: TERMINAL_STREAM_MAX_BYTES,
                maxItems: TERMINAL_STREAM_MAX_ITEMS,
                resyncItem: terminalResyncRequired,
                sizeOf: terminalStreamEventByteSize,
              });
              yield* Effect.acquireRelease(
                terminalManager.attachStream(input, (event) =>
                  buffer.offer(event).pipe(Effect.asVoid),
                ),
                (unsubscribe) => Effect.sync(unsubscribe),
              );
              return buffer.stream;
            }),
          ),
          { "rpc.aggregate": "terminal" },
        ),
      [WS_METHODS.terminalList]: (input) =>
        observeRpcEffect(
          WS_METHODS.terminalList,
          terminalManager.list(input).pipe(Effect.map((terminals) => ({ terminals }))),
          { "rpc.aggregate": "terminal" },
        ),
      [WS_METHODS.terminalRead]: (input) =>
        observeRpcEffect(WS_METHODS.terminalRead, terminalManager.read(input), {
          "rpc.aggregate": "terminal",
        }),
      [WS_METHODS.terminalWrite]: (input) =>
        observeRpcEffect(WS_METHODS.terminalWrite, terminalManager.write(input), {
          "rpc.aggregate": "terminal",
        }),
      [WS_METHODS.terminalResize]: (input) =>
        observeRpcEffect(WS_METHODS.terminalResize, terminalManager.resize(input), {
          "rpc.aggregate": "terminal",
        }),
      [WS_METHODS.terminalClear]: (input) =>
        observeRpcEffect(WS_METHODS.terminalClear, terminalManager.clear(input), {
          "rpc.aggregate": "terminal",
        }),
      [WS_METHODS.terminalRestart]: (input) =>
        observeRpcEffect(WS_METHODS.terminalRestart, terminalManager.restart(input), {
          "rpc.aggregate": "terminal",
        }),
      [WS_METHODS.terminalClose]: (input) =>
        observeRpcEffect(WS_METHODS.terminalClose, terminalManager.close(input), {
          "rpc.aggregate": "terminal",
        }),
      [WS_METHODS.terminalGetLayout]: (input) =>
        observeRpcEffect(WS_METHODS.terminalGetLayout, terminalManager.getLayout(input), {
          "rpc.aggregate": "terminal",
        }),
      [WS_METHODS.terminalSetLayout]: (input, metadata) =>
        observeRpcEffect(
          WS_METHODS.terminalSetLayout,
          Effect.gen(function* () {
            const mayPublish = yield* BackgroundPolicy.mayPublishTerminalLayout(
              backgroundPolicy,
              currentSessionId,
              RpcClientId.make(metadata.client.id),
            );
            if (mayPublish) {
              return yield* terminalManager.setLayout(input);
            }
            const current = yield* terminalManager.getLayout({ threadId: input.threadId });
            // With no existing document there is nothing to fight over, so
            // let an older/unreported client establish the initial layout.
            return current.layout ?? (yield* terminalManager.setLayout(input));
          }),
          { "rpc.aggregate": "terminal" },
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
      [WS_METHODS.previewOpen]: (input) =>
        observeRpcEffect(WS_METHODS.previewOpen, previewManager.open(input), {
          "rpc.aggregate": "preview",
        }),
      [WS_METHODS.previewNavigate]: (input) =>
        observeRpcEffect(WS_METHODS.previewNavigate, previewManager.navigate(input), {
          "rpc.aggregate": "preview",
        }),
      [WS_METHODS.previewResize]: (input) =>
        observeRpcEffect(WS_METHODS.previewResize, previewManager.resize(input), {
          "rpc.aggregate": "preview",
        }),
      [WS_METHODS.previewRefresh]: (input) =>
        observeRpcEffect(WS_METHODS.previewRefresh, previewManager.refresh(input), {
          "rpc.aggregate": "preview",
        }),
      [WS_METHODS.previewClose]: (input) =>
        observeRpcEffect(WS_METHODS.previewClose, previewManager.close(input), {
          "rpc.aggregate": "preview",
        }),
      [WS_METHODS.previewStopLocalServer]: (input) =>
        observeRpcEffect(WS_METHODS.previewStopLocalServer, portDiscovery.stop(input), {
          "rpc.aggregate": "preview",
        }),
      [WS_METHODS.previewList]: (input) =>
        observeRpcEffect(WS_METHODS.previewList, previewManager.list(input), {
          "rpc.aggregate": "preview",
        }),
      [WS_METHODS.previewRemoteSnapshot]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewRemoteSnapshot,
          Effect.gen(function* () {
            const environmentId = yield* serverEnvironment.getEnvironmentId;
            const issuedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
            const frame = yield* captureRemotePreviewSnapshot({
              broker: previewAutomationBroker,
              environmentId,
              sessionId: currentSessionId,
              request: input,
              issuedAt,
            });
            // What the rendering desktop last reported, so every viewer of
            // the frame can tell an agent has the tab.
            const tab = (yield* previewManager.list({ threadId: input.threadId })).sessions.find(
              (session) => session.tabId === input.tabId,
            );
            return tab?.agentControl === undefined
              ? frame
              : { ...frame, agentControl: tab.agentControl };
          }),
          { "rpc.aggregate": "preview" },
        ),
      [WS_METHODS.previewRemoteInput]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewRemoteInput,
          Effect.gen(function* () {
            const environmentId = yield* serverEnvironment.getEnvironmentId;
            const issuedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
            return yield* dispatchRemotePreviewInput({
              broker: previewAutomationBroker,
              environmentId,
              sessionId: currentSessionId,
              request: input,
              issuedAt,
            });
          }),
          { "rpc.aggregate": "preview" },
        ),
      [WS_METHODS.previewMediaWatch]: (input) =>
        observeRpcStream(
          WS_METHODS.previewMediaWatch,
          previewMediaBroker.watch(input, currentSessionId),
          { "rpc.aggregate": "preview" },
        ),
      [WS_METHODS.previewMediaTicket]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewMediaTicket,
          previewMediaBroker.issueTicket(input, currentSessionId),
          { "rpc.aggregate": "preview" },
        ),
      [WS_METHODS.previewHostMediaTicket]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewHostMediaTicket,
          previewMediaBroker.issueHostTicket(input, currentSessionId),
          { "rpc.aggregate": "preview" },
        ),
      [WS_METHODS.previewRemoteFrames]: (input) =>
        observeRpcStream(WS_METHODS.previewRemoteFrames, remoteFrameRelay.watch(input), {
          "rpc.aggregate": "preview",
        }),
      [WS_METHODS.previewRemoteFramePublish]: (input) =>
        observeRpcEffect(WS_METHODS.previewRemoteFramePublish, remoteFrameRelay.publish(input), {
          "rpc.aggregate": "preview",
        }),
      [WS_METHODS.previewTabAudioWatch]: (input) =>
        observeRpcStream(WS_METHODS.previewTabAudioWatch, tabAudioRelay.listen(input), {
          "rpc.aggregate": "preview",
        }),
      // Nothing to store: the listener's own account of playback lands in
      // this RPC's trace span, next to the relay's spans for the same tab.
      [WS_METHODS.previewTabAudioReport]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewTabAudioReport,
          Effect.annotateCurrentSpan({
            "tabAudio.threadId": input.threadId,
            "tabAudio.tabId": input.tabId,
            "tabAudio.batches": input.batches,
            "tabAudio.batchesWhileLocked": input.batchesWhileLocked,
            "tabAudio.packetsDecoded": input.packetsDecoded,
            "tabAudio.framesOut": input.framesOut,
            "tabAudio.buffersStarted": input.buffersStarted,
            "tabAudio.lateDropped": input.lateDropped,
            "tabAudio.contextState": input.contextState,
            ...(input.lastError === undefined ? {} : { "tabAudio.lastError": input.lastError }),
          }),
          { "rpc.aggregate": "preview" },
        ),
      [WS_METHODS.previewTabAudioPublish]: (input) =>
        observeRpcEffect(WS_METHODS.previewTabAudioPublish, tabAudioRelay.publish(input), {
          "rpc.aggregate": "preview",
        }),
      [WS_METHODS.previewReportActivity]: (input) =>
        observeRpcEffect(WS_METHODS.previewReportActivity, previewManager.reportActivity(input), {
          "rpc.aggregate": "preview",
        }),
      [WS_METHODS.previewReportStatus]: (input) =>
        observeRpcEffect(WS_METHODS.previewReportStatus, previewManager.reportStatus(input), {
          "rpc.aggregate": "preview",
        }),
      [WS_METHODS.previewAutomationConnect]: (input) =>
        observeRpcStreamEffect(
          WS_METHODS.previewAutomationConnect,
          // Only the desktop on this machine may receive saved-password
          // changes: a paired client claiming the role would be handed every
          // new password typed into another device's settings.
          previewAutomationBroker
            .connect(
              input.manageCredentials && !isLocalDesktopSession
                ? { ...input, manageCredentials: false }
                : input,
              currentSessionId,
            )
            .pipe(
              Effect.map((events) =>
                input.streamsTabAudio
                  ? TabAudioRelay.withTabAudioDemand(events, tabAudioRelay.demand)
                  : events,
              ),
              Effect.map((events) =>
                input.streamsRemoteFrames
                  ? RemoteFrameRelay.withRemoteFrameDemand(events, remoteFrameRelay)
                  : events,
              ),
              Effect.map((events) =>
                input.streamsPreviewMedia
                  ? PreviewMediaBroker.withPreviewMediaDemand(events, previewMediaBroker)
                  : events,
              ),
            ),
          { "rpc.aggregate": "preview-automation" },
        ),
      [WS_METHODS.previewAutomationRespond]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewAutomationRespond,
          previewAutomationBroker.respond(input),
          { "rpc.aggregate": "preview-automation" },
        ),
      [WS_METHODS.previewAutomationFocusHost]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewAutomationFocusHost,
          previewAutomationBroker.focusHost(input),
          { "rpc.aggregate": "preview-automation" },
        ),
      [WS_METHODS.previewAccountsSnapshot]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewAccountsSnapshot,
          Effect.flatMap(serverEnvironment.getEnvironmentId, (environmentId) =>
            remoteAccountsSnapshot({
              broker: previewAutomationBroker,
              environmentId,
              refresh: input.refresh ?? false,
            }),
          ),
          { "rpc.aggregate": "preview-credentials" },
        ),
      [WS_METHODS.previewAccountsSignOut]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewAccountsSignOut,
          Effect.flatMap(serverEnvironment.getEnvironmentId, (environmentId) =>
            remoteAccountsSignOut({
              broker: previewAutomationBroker,
              environmentId,
              signOut: input,
            }),
          ),
          { "rpc.aggregate": "preview-credentials" },
        ),
      [WS_METHODS.previewAccountsLink]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewAccountsLink,
          Effect.flatMap(serverEnvironment.getEnvironmentId, (environmentId) =>
            remoteAccountsLink({
              broker: previewAutomationBroker,
              environmentId,
              link: input,
            }),
          ),
          { "rpc.aggregate": "preview-credentials" },
        ),
      [WS_METHODS.previewCredentialsList]: () =>
        observeRpcEffect(
          WS_METHODS.previewCredentialsList,
          Effect.flatMap(serverEnvironment.getEnvironmentId, (environmentId) =>
            listRemoteCredentials({ broker: previewAutomationBroker, environmentId }),
          ),
          { "rpc.aggregate": "preview-credentials" },
        ),
      [WS_METHODS.previewCredentialsSave]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewCredentialsSave,
          Effect.flatMap(serverEnvironment.getEnvironmentId, (environmentId) =>
            saveRemoteCredential({
              broker: previewAutomationBroker,
              environmentId,
              credential: input,
            }),
          ),
          { "rpc.aggregate": "preview-credentials" },
        ),
      [WS_METHODS.previewCredentialsRemove]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewCredentialsRemove,
          Effect.flatMap(serverEnvironment.getEnvironmentId, (environmentId) =>
            removeRemoteCredential({
              broker: previewAutomationBroker,
              environmentId,
              request: input,
            }),
          ),
          { "rpc.aggregate": "preview-credentials" },
        ),
      [WS_METHODS.previewPasskeysSnapshot]: () =>
        observeRpcEffect(
          WS_METHODS.previewPasskeysSnapshot,
          Effect.flatMap(serverEnvironment.getEnvironmentId, (environmentId) =>
            remotePasskeysSnapshot({ broker: previewAutomationBroker, environmentId }),
          ),
          { "rpc.aggregate": "preview-credentials" },
        ),
      [WS_METHODS.previewPasskeysSetSite]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewPasskeysSetSite,
          Effect.flatMap(serverEnvironment.getEnvironmentId, (environmentId) =>
            remotePasskeysSetSite({
              broker: previewAutomationBroker,
              environmentId,
              request: input,
            }),
          ),
          { "rpc.aggregate": "preview-credentials" },
        ),
      [WS_METHODS.previewPasskeysRemove]: (input) =>
        observeRpcEffect(
          WS_METHODS.previewPasskeysRemove,
          Effect.flatMap(serverEnvironment.getEnvironmentId, (environmentId) =>
            remotePasskeysRemove({
              broker: previewAutomationBroker,
              environmentId,
              request: input,
            }),
          ),
          { "rpc.aggregate": "preview-credentials" },
        ),
      [WS_METHODS.remoteControlHostConnect]: (input) =>
        observeRpcStreamEffect(
          WS_METHODS.remoteControlHostConnect,
          authorizeDesktopHostEffect(remoteControlBroker.connectHost(input, currentSessionId)),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlHostRespond]: (input) =>
        observeRpcEffect(
          WS_METHODS.remoteControlHostRespond,
          authorizeDesktopHostEffect(remoteControlBroker.respondToRequest(input, currentSessionId)),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlHostPublishFrame]: (input) =>
        observeRpcEffect(
          WS_METHODS.remoteControlHostPublishFrame,
          authorizeDesktopHostEffect(remoteControlBroker.publishFrame(input, currentSessionId)),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlHostPublishVideoChunk]: (input) =>
        observeRpcEffect(
          WS_METHODS.remoteControlHostPublishVideoChunk,
          authorizeDesktopHostEffect(
            remoteControlBroker.publishVideoChunk(input, currentSessionId),
          ),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlHostAcknowledgeInput]: (input) =>
        observeRpcEffect(
          WS_METHODS.remoteControlHostAcknowledgeInput,
          authorizeDesktopHostEffect(remoteControlBroker.acknowledgeInput(input, currentSessionId)),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlHostReportStatus]: (input) =>
        observeRpcEffect(
          WS_METHODS.remoteControlHostReportStatus,
          authorizeDesktopHostEffect(remoteControlBroker.reportHostStatus(input, currentSessionId)),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlHostEnd]: (input) =>
        observeRpcEffect(
          WS_METHODS.remoteControlHostEnd,
          authorizeDesktopHostEffect(remoteControlBroker.endByHost(input, currentSessionId)),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlRequestAccess]: (input) =>
        observeRpcEffect(
          WS_METHODS.remoteControlRequestAccess,
          remoteControlBroker.requestAccess(input, {
            sessionId: currentSessionId,
            subject: currentSession.subject,
            client: {
              label: currentSession.subject,
              deviceType: "unknown",
            },
          }),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlWatch]: (input) =>
        observeRpcStreamEffect(
          WS_METHODS.remoteControlWatch,
          remoteControlBroker.watch(input, currentSessionId),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlSendInput]: (input) =>
        observeRpcEffect(
          WS_METHODS.remoteControlSendInput,
          remoteControlBroker.sendInput(input, currentSessionId),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlCancel]: (input) =>
        observeRpcEffect(
          WS_METHODS.remoteControlCancel,
          remoteControlBroker.cancel(input, currentSessionId),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlMediaTicket]: (input) =>
        observeRpcEffect(
          WS_METHODS.remoteControlMediaTicket,
          remoteControlBroker.issueMediaTicket(input, currentSessionId),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlHostMediaTicket]: (input) =>
        observeRpcEffect(
          WS_METHODS.remoteControlHostMediaTicket,
          authorizeDesktopHostEffect(
            remoteControlBroker.issueHostMediaTicket(input, currentSessionId),
          ),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.remoteControlHostReportPointer]: (input) =>
        observeRpcEffect(
          WS_METHODS.remoteControlHostReportPointer,
          authorizeDesktopHostEffect(remoteControlBroker.reportPointer(input, currentSessionId)),
          { "rpc.aggregate": "remote-control" },
        ),
      [WS_METHODS.hostApprovalSubscribe]: () =>
        observeRpcStream(WS_METHODS.hostApprovalSubscribe, hostApprovalBroker.subscribe, {
          "rpc.aggregate": "host-approval",
        }),
      [WS_METHODS.hostApprovalRequest]: (input) =>
        observeRpcEffect(
          WS_METHODS.hostApprovalRequest,
          authorizeDesktopHostEffect(hostApprovalBroker.request(input)),
          { "rpc.aggregate": "host-approval" },
        ),
      [WS_METHODS.hostApprovalRespond]: (input) =>
        observeRpcEffect(WS_METHODS.hostApprovalRespond, hostApprovalBroker.respond(input), {
          "rpc.aggregate": "host-approval",
        }),
      [WS_METHODS.hostApprovalCancel]: (input) =>
        observeRpcEffect(
          WS_METHODS.hostApprovalCancel,
          authorizeDesktopHostEffect(hostApprovalBroker.cancel(input)),
          { "rpc.aggregate": "host-approval" },
        ),
      [WS_METHODS.vmAgentCreate]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentCreate,
          Effect.gen(function* () {
            // Create the agent's dedicated chat thread first, then the agent.
            const threadId = yield* createAgentThread(input.name).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            );
            const agent = yield* vmManager.create({ ...input, threadId });
            yield* vmAgentWorkspace.ensure(agent.vmAgentId).pipe(Effect.ignoreCause({ log: true }));
            return agent;
          }),
          { "rpc.aggregate": "vm" },
        ),
      [WS_METHODS.vmAgentBuilderOpen]: () =>
        observeRpcEffect(
          WS_METHODS.vmAgentBuilderOpen,
          openAgentBuilderThread.pipe(
            Effect.map((threadId) => ({ threadId })),
            Effect.mapError((cause) =>
              toDispatchCommandError(cause, "The Agent Builder chat could not be opened."),
            ),
          ),
          { "rpc.aggregate": "vm" },
        ),
      [WS_METHODS.vmAgentDelete]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentDelete,
          vmManager.deleteAgent(input.vmAgentId).pipe(
            // A deleted agent's calls end with it.
            Effect.tap(() => agentCalls.endForAgent(input.vmAgentId)),
            Effect.flatMap((threadId) =>
              threadId === null ? Effect.void : deleteAgentThread(threadId),
            ),
          ),
          { "rpc.aggregate": "vm" },
        ),
      [WS_METHODS.vmAgentStart]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentStart,
          Effect.gen(function* () {
            const agent = yield* vmAgentStore.getById(input.vmAgentId).pipe(Effect.orDie);
            if (Option.isSome(agent) && agent.value.status !== "running") {
              const backlogCount = yield* vmAgentWorkspace.prepareResume(
                input.vmAgentId,
                input.backlog,
              );
              if (backlogCount > 0) return { backlogCount };
            }
            const started = yield* vmManager.setStatus(input.vmAgentId, "running");
            yield* vmAgentTaskScheduler.wake();
            return started;
          }),
          { "rpc.aggregate": "vm" },
        ),
      [WS_METHODS.vmAgentStop]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentStop,
          vmManager
            .setStatus(input.vmAgentId, "stopped")
            .pipe(Effect.tap(() => vmAgentTaskScheduler.interruptAgent(input.vmAgentId))),
          { "rpc.aggregate": "vm" },
        ),
      [WS_METHODS.vmAgentRename]: (input) =>
        observeRpcEffect(WS_METHODS.vmAgentRename, vmManager.rename(input.vmAgentId, input.name), {
          "rpc.aggregate": "vm",
        }),
      [WS_METHODS.vmAgentVoiceSet]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentVoiceSet,
          vmManager.setVoice(input.vmAgentId, input.voice),
          { "rpc.aggregate": "vm" },
        ),
      [WS_METHODS.messagesGet]: (_input) =>
        observeRpcEffect(WS_METHODS.messagesGet, agentMessages.overview, {
          "rpc.aggregate": "vm",
        }),
      [WS_METHODS.messagesConnect]: (input) =>
        observeRpcEffect(WS_METHODS.messagesConnect, agentMessages.connect(input.connected), {
          "rpc.aggregate": "vm",
        }),
      [WS_METHODS.messagesRulesSet]: (input) =>
        observeRpcEffect(WS_METHODS.messagesRulesSet, agentMessages.setRules(input.rules), {
          "rpc.aggregate": "vm",
        }),
      [WS_METHODS.messagesOpenPrivacySettings]: (input) =>
        observeRpcEffect(
          WS_METHODS.messagesOpenPrivacySettings,
          agentMessages.openPrivacySettings(input.pane).pipe(Effect.as({})),
          { "rpc.aggregate": "vm" },
        ),
      [WS_METHODS.messagesConversations]: (input) =>
        observeRpcEffect(
          WS_METHODS.messagesConversations,
          agentMessages.conversations(input.query, input.refreshContacts),
          {
            "rpc.aggregate": "vm",
          },
        ),
      [WS_METHODS.messagesSendTest]: (input) =>
        observeRpcEffect(WS_METHODS.messagesSendTest, agentMessages.sendTest(input.vmAgentId), {
          "rpc.aggregate": "vm",
        }),
      [WS_METHODS.messagesInboxSet]: (input) =>
        observeRpcEffect(WS_METHODS.messagesInboxSet, agentMessages.setInbox(input.inboxAddress), {
          "rpc.aggregate": "vm",
        }),
      [WS_METHODS.messagesContactsApprovalModeSet]: (input) =>
        observeRpcEffect(
          WS_METHODS.messagesContactsApprovalModeSet,
          agentMessages.setContactsApprovalMode(input.mode),
          { "rpc.aggregate": "vm" },
        ),
      [WS_METHODS.messagesAgentSet]: (input) =>
        observeRpcEffect(WS_METHODS.messagesAgentSet, agentMessages.setAgent(input), {
          "rpc.aggregate": "vm",
        }),
      [WS_METHODS.messagesRemoteAgentSet]: (input) =>
        observeRpcEffect(WS_METHODS.messagesRemoteAgentSet, agentMessages.setRemoteAgent(input), {
          "rpc.aggregate": "vm",
        }),
      [WS_METHODS.vmAgentSubscribe]: (_input) =>
        observeRpcStream(
          WS_METHODS.vmAgentSubscribe,
          Stream.unwrap(
            Effect.gen(function* () {
              const buffer = yield* ByteBoundedResyncBuffer.make<VmAgentStreamItem>({
                maxBytes: VM_AGENT_STREAM_MAX_BYTES,
                maxItems: VM_STREAM_MAX_ITEMS,
                resyncItem: vmResyncRequired,
                sizeOf: vmAgentStreamItemByteSize,
              });
              yield* Effect.acquireRelease(
                vmManager.subscribeAgents((event) => buffer.offer(event).pipe(Effect.asVoid)),
                (unsubscribe) => Effect.sync(unsubscribe),
              );
              return buffer.stream;
            }),
          ),
          { "rpc.aggregate": "vm" },
        ),
      [WS_METHODS.vmAgentWorkspaceSubscribe]: (input) =>
        observeRpcStream(
          WS_METHODS.vmAgentWorkspaceSubscribe,
          Stream.unwrap(
            Effect.gen(function* () {
              const buffer = yield* ByteBoundedResyncBuffer.make<VmAgentWorkspaceStreamItem>({
                maxBytes: VM_WORKSPACE_STREAM_MAX_BYTES,
                maxItems: VM_STREAM_MAX_ITEMS,
                resyncItem: vmResyncRequired,
                sizeOf: vmWorkspaceStreamItemByteSize,
              });
              yield* Effect.acquireRelease(
                vmAgentWorkspace.subscribe(input.vmAgentId, (snapshot) =>
                  buffer.offer(snapshot).pipe(Effect.asVoid),
                ),
                (unsubscribe) => Effect.sync(unsubscribe),
              );
              return buffer.stream;
            }),
          ),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentRulesGet]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentRulesGet,
          Effect.gen(function* () {
            const { rulesPath } = yield* resolveVmAgentRulesFile(input.vmAgentId);
            return yield* readVmAgentRulesFile({
              fileSystem,
              rulesPath,
              vmAgentId: input.vmAgentId,
            }).pipe(
              Effect.mapError(
                (error) =>
                  new VmAgentWorkspaceOperationError({
                    operation: "reading agent rules",
                    detail: error.detail,
                  }),
              ),
            );
          }),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentRulesUpdate]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentRulesUpdate,
          Effect.gen(function* () {
            const { claudeRulesPath, rulesPath } = yield* resolveVmAgentRulesFile(input.vmAgentId);
            return yield* writeVmAgentRulesFile({
              claudeRulesPath,
              content: input.content,
              fileSystem,
              rulesPath,
              vmAgentId: input.vmAgentId,
            }).pipe(
              Effect.mapError(
                (error) =>
                  new VmAgentWorkspaceOperationError({
                    operation: "saving agent rules",
                    detail: error.detail,
                  }),
              ),
            );
          }),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentAttentionSubscribe]: () =>
        observeRpcStream(
          WS_METHODS.vmAgentAttentionSubscribe,
          Stream.unwrap(
            Effect.gen(function* () {
              const buffer = yield* ByteBoundedResyncBuffer.make<VmAgentAttentionStreamItem>({
                maxBytes: VM_AGENT_STREAM_MAX_BYTES,
                maxItems: VM_STREAM_MAX_ITEMS,
                resyncItem: vmResyncRequired,
                sizeOf: vmAttentionStreamItemByteSize,
              });
              yield* Effect.acquireRelease(
                vmAgentWorkspace.subscribeAttention((snapshot) =>
                  buffer.offer(snapshot).pipe(Effect.asVoid),
                ),
                (unsubscribe) => Effect.sync(unsubscribe),
              );
              return buffer.stream;
            }),
          ),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentInboxPage]: (before) =>
        observeRpcEffect(WS_METHODS.vmAgentInboxPage, vmAgentWorkspace.inboxPage(before), {
          "rpc.aggregate": "vm-workspace",
        }),
      [WS_METHODS.vmAgentCollaborationSubscribe]: (input) =>
        observeRpcStream(
          WS_METHODS.vmAgentCollaborationSubscribe,
          Stream.unwrap(
            Effect.gen(function* () {
              const buffer =
                yield* ByteBoundedResyncBuffer.make<VmAgentCollaborationWireStreamItem>({
                  maxBytes: VM_WORKSPACE_STREAM_MAX_BYTES,
                  maxItems: VM_STREAM_MAX_ITEMS,
                  resyncItem: vmResyncRequired,
                  sizeOf: vmCollaborationStreamItemByteSize,
                });
              const subscription =
                VmAgentCollaboration.collaborationSubscriptionMode(input.compact) === "compact"
                  ? vmAgentCollaboration.subscribe((snapshot) =>
                      buffer.offer(snapshot).pipe(Effect.asVoid),
                    )
                  : vmAgentCollaboration.subscribeLegacy((snapshot) =>
                      buffer.offer(snapshot).pipe(Effect.asVoid),
                    );
              yield* Effect.acquireRelease(subscription, (unsubscribe) => Effect.sync(unsubscribe));
              return buffer.stream;
            }),
          ),
          { "rpc.aggregate": "vm-collaboration" },
        ),
      [WS_METHODS.vmAgentCollaborationGet]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentCollaborationGet,
          vmAgentCollaboration.getDetail({ kind: "user" }, input.delegationId, {
            ...(input.beforeSequence === undefined ? {} : { beforeSequence: input.beforeSequence }),
            messageLimit: VmAgentCollaboration.delegationDetailMessageLimit(input.paged),
          }),
          { "rpc.aggregate": "vm-collaboration" },
        ),
      [WS_METHODS.vmAgentCollaborationSendMessage]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentCollaborationSendMessage,
          vmAgentCollaboration
            .sendMessage({ kind: "user" }, input)
            .pipe(Effect.tap(() => vmAgentTaskScheduler.wake())),
          { "rpc.aggregate": "vm-collaboration" },
        ),
      [WS_METHODS.vmAgentCollaborationCancel]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentCollaborationCancel,
          vmAgentCollaboration.cancel({ kind: "user" }, input.delegationId),
          { "rpc.aggregate": "vm-collaboration" },
        ),
      [WS_METHODS.vmAgentTaskCreate]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentTaskCreate,
          vmAgentWorkspace
            .createTask({ ...input, createdBy: "user", activate: true })
            .pipe(Effect.tap(() => vmAgentTaskScheduler.wake())),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentTaskUpdate]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentTaskUpdate,
          vmAgentWorkspace.updateTask(input).pipe(Effect.tap(() => vmAgentTaskScheduler.wake())),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentTaskDelete]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentTaskDelete,
          vmAgentWorkspace.deleteTask(input.vmAgentId, input.taskId),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentTaskRunNow]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentTaskRunNow,
          vmAgentWorkspace
            .runTaskNow(input.vmAgentId, input.taskId)
            .pipe(Effect.tap(() => vmAgentTaskScheduler.wake())),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentTaskGeneratePrompt]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentTaskGeneratePrompt,
          Effect.gen(function* () {
            yield* vmAgentWorkspace.ensure(input.vmAgentId);
            const agent = yield* vmAgentStore.getById(input.vmAgentId).pipe(
              Effect.mapError(
                (error) =>
                  new VmAgentWorkspaceOperationError({
                    operation: "resolving agent for prompt generation",
                    detail: error.message,
                  }),
              ),
            );
            if (Option.isNone(agent)) {
              return yield* new VmAgentNotFoundError({ vmAgentId: input.vmAgentId });
            }
            if (agent.value.threadId === null) {
              return yield* new VmAgentWorkspaceOperationError({
                operation: "generating task prompt",
                detail: "The agent has no dedicated chat session.",
              });
            }
            const thread = yield* projectionSnapshotQuery
              .getThreadShellById(agent.value.threadId)
              .pipe(
                Effect.mapError(
                  (error) =>
                    new VmAgentWorkspaceOperationError({
                      operation: "resolving task generation model",
                      detail: error.message,
                    }),
                ),
              );
            if (Option.isNone(thread)) {
              return yield* new VmAgentWorkspaceOperationError({
                operation: "generating task prompt",
                detail: "The agent chat session no longer exists.",
              });
            }
            const modelSelection = ServerSettings.resolveUtilityAiModelSelection(
              yield* serverSettings.getSettings.pipe(
                Effect.mapError(
                  (error) =>
                    new VmAgentWorkspaceOperationError({
                      operation: "resolving Utility AI model for task drafting",
                      detail: error.message,
                    }),
                ),
              ),
            );
            return yield* textGeneration.generateVmAgentTaskPrompt({
              cwd: thread.value.worktreePath ?? config.agentsWorkspaceDir,
              agentName: agent.value.name,
              agentPurpose: agent.value.purpose,
              request: input.request,
              currentTime: yield* nowIso,
              modelSelection,
            });
          }),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentNotificationMarkRead]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentNotificationMarkRead,
          vmAgentWorkspace.markNotificationRead(input.vmAgentId, input.notificationId),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentNotificationUpdate]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentNotificationUpdate,
          vmAgentWorkspace.updateNotification(input),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentNotificationDismissAll]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentNotificationDismissAll,
          vmAgentWorkspace.dismissAllNotifications(input),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.agentModeAutoAnswersSubscribe]: () =>
        observeRpcStream(WS_METHODS.agentModeAutoAnswersSubscribe, agentModeAutoAnswers.stream, {
          "rpc.aggregate": "agent-mode",
        }),
      [WS_METHODS.agentModeAutoAnswerHold]: (input) =>
        observeRpcEffect(WS_METHODS.agentModeAutoAnswerHold, agentModeAutoAnswers.hold(input), {
          "rpc.aggregate": "agent-mode",
        }),
      [WS_METHODS.vmAgentCallsSubscribe]: (input) =>
        observeRpcStream(
          WS_METHODS.vmAgentCallsSubscribe,
          input.presentComposerCalls
            ? agentCalls.changes
            : agentCalls.changes.pipe(
                Stream.map((snapshot) => ({
                  ...snapshot,
                  calls: snapshot.calls.filter((call) => call.composerThreadId === undefined),
                })),
              ),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentCallPlace]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentCallPlace,
          sessionDeviceLabel(sessions, currentSessionId).pipe(
            Effect.flatMap((deviceLabel) =>
              agentCalls.place({ vmAgentId: input.vmAgentId, deviceLabel }),
            ),
          ),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentCallDecline]: (input) =>
        observeRpcEffect(WS_METHODS.vmAgentCallDecline, agentCalls.decline(input.callId), {
          "rpc.aggregate": "vm-workspace",
        }),
      [WS_METHODS.vmAgentCallReply]: (input) =>
        observeRpcEffect(WS_METHODS.vmAgentCallReply, replyToAgentCall(input), {
          "rpc.aggregate": "vm-workspace",
        }),
      [WS_METHODS.vmAgentCallEnd]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentCallEnd,
          agentCalls.end(input.callId, { ifRinging: input.ifRinging === true }),
          {
            "rpc.aggregate": "vm-workspace",
          },
        ),
      [WS_METHODS.vmAgentCallRoster]: (input) =>
        observeRpcEffect(WS_METHODS.vmAgentCallRoster, agentCallLive.roster(input.callId), {
          "rpc.aggregate": "vm-workspace",
        }),
      [WS_METHODS.vmAgentCallAddParticipant]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentCallAddParticipant,
          agentCallLive.addParticipant(input),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentCallRemoveParticipant]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentCallRemoveParticipant,
          agentCallLive.removeParticipant(input),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentBlockerResolve]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentBlockerResolve,
          Effect.gen(function* () {
            const resolvedBy = input.dismissed === true ? "dismissed" : "user";
            const resolved = yield* vmAgentWorkspace.resolveBlocker({
              vmAgentId: input.vmAgentId,
              blockerId: input.blockerId,
              resolvedBy,
            });
            // Only on a real transition: resolving an already-resolved
            // blocker (a double click, two clients racing) must not start a
            // second turn saying the same thing.
            if (Option.isNone(resolved)) return;
            // Nor when the user already answered in the chat: their message
            // is the hand-off, and a canned turn after it says the same
            // thing twice, less well.
            if (input.answeredInChat === true) return;
            const agent = yield* vmAgentStore
              .getById(input.vmAgentId)
              .pipe(Effect.orElseSucceed(() => Option.none()));
            const threadId = Option.isSome(agent) ? agent.value.threadId : null;
            if (threadId === null) return;
            yield* notifyAgentBlockerResolved({
              threadId,
              title: resolved.value.title,
              resolvedBy,
            });
          }).pipe(Effect.asVoid),
          { "rpc.aggregate": "vm-workspace" },
        ),
      [WS_METHODS.vmAgentNotificationPreferencesUpdate]: (input) =>
        observeRpcEffect(
          WS_METHODS.vmAgentNotificationPreferencesUpdate,
          vmAgentWorkspace.updateNotificationPreferences(input),
          { "rpc.aggregate": "vm-workspace" },
        ),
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
    };
    const agentHandlers: WsHandlerSet<RpcGroup.Rpcs<typeof agentRpcGroup>> = handlers;
    const previewHandlers: WsHandlerSet<RpcGroup.Rpcs<typeof previewRpcGroup>> = handlers;
    const workspaceHandlers: WsHandlerSet<RpcGroup.Rpcs<typeof workspaceRpcGroup>> = handlers;
    const serverHandlers: WsHandlerSet<RpcGroup.Rpcs<typeof serverRpcGroup>> = handlers;
    return Context.mergeAll(
      yield* agentRpcGroup.toHandlers(agentHandlers),
      yield* previewRpcGroup.toHandlers(previewHandlers),
      yield* workspaceRpcGroup.toHandlers(workspaceHandlers),
      yield* serverRpcGroup.toHandlers(serverHandlers),
    );
  });

const makeWsRpcLayer = (...args: Parameters<typeof makeWsRpcHandlers>) =>
  Layer.effectContext(makeWsRpcHandlers(...args));

/**
 * The binary media channel. Authenticated by the single-use ticket a
 * session's owner issued over the RPC socket above, so it shares that
 * socket's authorization without parsing cookies or bearers itself.
 */
export const mediaChannelRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const relay = yield* MediaRelay.MediaRelay;
    return HttpRouter.add("GET", MEDIA_CHANNEL_PATH, mediaChannelRouteHandler(relay));
  }),
);

export const websocketRpcRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const previewAutomationBroker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const remoteControlBroker = yield* RemoteControlBroker.RemoteControlBroker;
    const hostApprovalBroker = yield* HostApprovalBroker.HostApprovalBroker;
    const tabAudioRelay = yield* TabAudioRelay.TabAudioRelay;
    const remoteFrameRelay = yield* RemoteFrameRelay.RemoteFrameRelay;
    const previewMediaBroker = yield* PreviewMediaBroker.PreviewMediaBroker;
    const serverSelfUpdate = yield* ServerSelfUpdate.ServerSelfUpdate;
    // One for the server, not one per socket: a sign-in keeps running on the
    // host when the page that started it reloads or a phone reconnects, and
    // the next connection must find it (and not start a second login).
    const providerAccountSwitch = yield* ProviderAccountSwitch.make();
    const handleRpcUpgrade = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const sessions = yield* SessionStore.SessionStore;
      const sessionChanges = yield* sessions.subscribeChanges;
      const session = yield* serverAuth.authenticateWebSocketUpgrade(request).pipe(
        Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
          failEnvironmentAuthInvalid(EnvironmentAuth.serverAuthCredentialReason(error)),
        ),
        Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
          failEnvironmentInternal("internal_error", error),
        ),
      );
      if (session.method === "browser-session-cookie") {
        const requestUrl = HttpServerRequest.toURL(request);
        if (
          Option.isNone(requestUrl) ||
          !isAllowedCookieWebSocketOrigin({
            originHeader: request.headers.origin,
            secFetchSiteHeader: request.headers["sec-fetch-site"],
            requestUrl: requestUrl.value,
            forwardedHost: request.headers["x-forwarded-host"],
            forwardedProto: request.headers["x-forwarded-proto"],
            devUrl: serverConfig.devUrl,
          })
        ) {
          return HttpServerResponse.text("Cross-origin WebSocket upgrade rejected.", {
            status: 403,
          });
        }
      }
      const rpcLayer = makeWsRpcLayer(
        session,
        previewAutomationBroker,
        remoteControlBroker,
        hostApprovalBroker,
        tabAudioRelay,
        remoteFrameRelay,
        previewMediaBroker,
      ).pipe(
        Layer.provideMerge(RpcSerialization.layerJson),
        Layer.provide(ProviderMaintenanceRunner.layer),
        Layer.provide(
          Layer.succeed(ProviderAccountSwitch.ProviderAccountSwitch, providerAccountSwitch),
        ),
        Layer.provide(Layer.succeed(ServerSelfUpdate.ServerSelfUpdate, serverSelfUpdate)),
        Layer.provide(
          SourceControlDiscovery.layer.pipe(
            Layer.provide(
              SourceControlProviderRegistry.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    AzureDevOpsCli.layer,
                    BitbucketApi.layer,
                    GitHubCli.layer,
                    GitLabCli.layer,
                  ),
                ),
                Layer.provideMerge(GitVcsDriver.layer),
                Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProjectConfig.layer))),
              ),
            ),
            Layer.provide(VcsProcess.layer),
          ),
        ),
      );
      const rpcWebSocket = RpcServer.toHttpEffectWebsocket(WsRpcGroup, {
        disableTracing: true,
      });
      const rpcWebSocketHttpEffect = yield* Effect.provide(rpcWebSocket, rpcLayer);
      return yield* Effect.acquireUseRelease(
        sessions.markConnected(session.sessionId),
        () => withSessionLifetime(session.sessionId, sessionChanges, rpcWebSocketHttpEffect),
        () => sessions.markDisconnected(session.sessionId),
      );
    }).pipe(
      Effect.catchTags({
        EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
        EnvironmentInternalError: HttpServerRespondable.toResponse,
      }),
    );
    return HttpRouter.add("GET", "/ws", handleRpcUpgrade);
  }),
);
