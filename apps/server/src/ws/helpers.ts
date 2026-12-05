import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type {
  AuthAccessStreamEvent,
  AuthSessionId,
  FilesystemBrowseFailure,
  OrchestrationEvent,
  OrchestrationThreadStreamItem,
  ProjectEntriesFailure,
  ProjectFileFailure,
  ProjectFileOperation,
  TerminalAttachStreamItem,
  TerminalEventStreamItem,
  TerminalLayoutStreamItem,
  TerminalMetadataStreamItem,
  VmAgentAttentionStreamItem,
  VmAgentCollaborationWireStreamItem,
  VmAgentStreamItem,
  VmAgentWorkspaceStreamItem,
} from "@t3tools/contracts";

import type * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import type * as SessionStore from "../auth/SessionStore.ts";
import type * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import type * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import type * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import type * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

export const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
export const EDITOR_DISCOVERY_TIMEOUT = Duration.seconds(5);
export const TERMINAL_STREAM_MAX_BYTES = 1024 * 1024;
export const TERMINAL_METADATA_STREAM_MAX_BYTES = 2 * 1024 * 1024;
export const TERMINAL_STREAM_MAX_ITEMS = 256;
export const terminalStreamTextEncoder = new TextEncoder();

export const terminalResyncRequired = {
  type: "resync-required" as const,
  reason: "slow-consumer" as const,
};

export function terminalSnapshotByteSize(snapshot: { readonly history: string }): number {
  return terminalStreamTextEncoder.encode(snapshot.history).byteLength + 2_048;
}

export function terminalStreamEventByteSize(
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

export function terminalMetadataEventByteSize(event: TerminalMetadataStreamItem): number {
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

export function terminalLayoutEventByteSize(event: TerminalLayoutStreamItem): number {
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

export function projectEntriesFailureContext(error: WorkspaceEntries.WorkspaceEntriesError): {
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

export function filesystemBrowseFailureContext(
  error: WorkspaceEntries.WorkspaceEntriesBrowseError,
): {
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

export function projectFileFailureContext(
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

export function projectSetupScriptCompatibilityDetail(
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

export function isThreadDetailEvent(event: OrchestrationEvent): event is Extract<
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

export const PROVIDER_STATUS_DEBOUNCE_MS = 200;
export const CONNECT_PROVIDER_REFRESH_MAX_AGE_MS = 60_000;
export const SHELL_RESUME_MAX_GAP = 1_000;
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

export const coalesceThreadStream = <E, R>(
  stream: Stream.Stream<OrchestrationThreadStreamItem, E, R>,
): Stream.Stream<OrchestrationThreadStreamItem, E, R> =>
  stream.pipe(
    Stream.groupedWithin(THREAD_DETAIL_COALESCE_MAX_CHUNK, THREAD_DETAIL_COALESCE_WINDOW),
    Stream.map(coalesceThreadStreamItems),
    Stream.flatMap((items) => Stream.fromIterable(items)),
  );

export function toAuthAccessStreamEvent(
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

export const VM_AGENT_STREAM_MAX_BYTES = 512 * 1024;
export const VM_WORKSPACE_STREAM_MAX_BYTES = 2 * 1024 * 1024;
export const VM_STREAM_MAX_ITEMS = 64;

export const vmResyncRequired = {
  type: "resync-required" as const,
  reason: "slow-consumer" as const,
};

export function vmAgentStreamItemByteSize(item: VmAgentStreamItem): number {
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

export function vmWorkspaceStreamItemByteSize(item: VmAgentWorkspaceStreamItem): number {
  return item.type === "resync-required"
    ? 256
    : terminalStreamTextEncoder.encode(JSON.stringify(item)).byteLength + 512;
}

export function vmAttentionStreamItemByteSize(item: VmAgentAttentionStreamItem): number {
  return item.type === "resync-required"
    ? 256
    : terminalStreamTextEncoder.encode(JSON.stringify(item)).byteLength + 512;
}

export function vmCollaborationStreamItemByteSize(
  item: VmAgentCollaborationWireStreamItem,
): number {
  return item.type === "resync-required"
    ? 256
    : terminalStreamTextEncoder.encode(JSON.stringify(item)).byteLength + 512;
}
