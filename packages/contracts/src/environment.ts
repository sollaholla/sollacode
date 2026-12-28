import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { EnvironmentId, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const ExecutionEnvironmentPlatformOs = Schema.Literals([
  "darwin",
  "linux",
  "windows",
  "unknown",
]);
export type ExecutionEnvironmentPlatformOs = typeof ExecutionEnvironmentPlatformOs.Type;

export const ExecutionEnvironmentPlatformArch = Schema.Literals(["arm64", "x64", "other"]);
export type ExecutionEnvironmentPlatformArch = typeof ExecutionEnvironmentPlatformArch.Type;

export const ExecutionEnvironmentPlatform = Schema.Struct({
  os: ExecutionEnvironmentPlatformOs,
  arch: ExecutionEnvironmentPlatformArch,
});
export type ExecutionEnvironmentPlatform = typeof ExecutionEnvironmentPlatform.Type;

/** How a server can replace itself with another version when asked over RPC:
    "boot-service" rewrites the systemd user unit and restarts it; "respawn"
    installs the target version and respawns the foreground process. */
export const ServerSelfUpdateMethod = Schema.Literals(["boot-service", "respawn"]);
export type ServerSelfUpdateMethod = typeof ServerSelfUpdateMethod.Type;

/** What update path a client should offer for a server: one of the RPC
    self-update methods above, or "desktop-managed" when the backend's
    version belongs to the Solla Code desktop app supervising it — updating the
    app on that machine is the only way to update the server. */
export const ServerSelfUpdateCapability = Schema.Literals([
  "boot-service",
  "respawn",
  "desktop-managed",
]);
export type ServerSelfUpdateCapability = typeof ServerSelfUpdateCapability.Type;

export const ExecutionEnvironmentCapabilities = Schema.Struct({
  repositoryIdentity: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  connectionProbe: Schema.optionalKey(Schema.Boolean),
  /** Server understands thread.settle / thread.unsettle commands. Absent on
      pre-settlement servers, so clients treat missing as unsupported and
      never send the commands under version skew. */
  threadSettlement: Schema.optionalKey(Schema.Boolean),
  /** Server understands thread.snooze / thread.unsnooze commands. Same
      version-skew contract as threadSettlement. */
  threadSnooze: Schema.optionalKey(Schema.Boolean),
  /** Server answers questions for chats in Agent mode itself, so a client
      must not also answer them. Absent on servers that leave it to the client. */
  agentModeAnswers: Schema.optionalKey(Schema.Boolean),
  /** Server persists disposable side-chat forks and promotion metadata. */
  threadSideChats: Schema.optionalKey(Schema.Boolean),
  /** Server answers orchestration.deleteArchivedThreads. Older servers get the
      archive cleaned one chat at a time. */
  archivedThreadBulkDelete: Schema.optionalKey(Schema.Boolean),
  /** Bulk deletion accepts exact chat IDs and their archive snapshot sequence. */
  archivedThreadBulkDeleteSnapshot: Schema.optionalKey(Schema.Boolean),
  /** Server answers orchestration.resumePausedThreads. Clients resume one chat at a time without it. */
  pausedThreadBulkResume: Schema.optionalKey(Schema.Boolean),
  /** Server honors `expectedActiveTurnId` on thread.turn.start. Without it a
      client must not send a start meant only for a chat that is still working:
      an older server would start it unconditionally. */
  turnStartActiveTurnGuard: Schema.optionalKey(Schema.Boolean),
  /** Server answers server.getDatabaseStorage and can compact its database
      at the next start. Clients hide the Storage section without it. */
  databaseCompaction: Schema.optionalKey(Schema.Boolean),
  chatHistoryCleanup: Schema.optionalKey(Schema.Boolean),
  /** Server answers server.getBackupWorktreesStatus and saves the backup
      folder's switch and free-space number. Clients show only the folder
      without it: an older server drops the other settings silently. */
  backupWorktreesControls: Schema.optionalKey(Schema.Boolean),
  /** Server answers server.getGlobalStandingRulesStatus and
      server.importGlobalStandingRules, and delivers `globalStandingRules`
      across providers. Clients hide the status and import UI when absent. */
  globalStandingRules: Schema.optionalKey(Schema.Boolean),
  /** Server relays remote-control video over the binary media channel
      (`/ws/media`) and answers remoteControl.mediaTicket. Viewers stay on the
      watch stream's MediaRecorder/JPEG picture without it. */
  remoteControlMediaChannel: Schema.optionalKey(Schema.Boolean),
  /** Server relays pushed browser-tab frames (preview.remoteFrames). Older
      servers only answer preview.remoteSnapshot, so clients keep polling. */
  remotePreviewFrames: Schema.optionalKey(Schema.Boolean),
  /** Server supports scoped preview video watches and binary media tickets.
      Clients retain JPEG streaming or snapshots when this flag is absent. */
  remotePreviewMediaChannel: Schema.optionalKey(Schema.Boolean),
  /** The update path clients should offer for this server. Absent on
      servers that must be relaunched manually (dev checkouts, Windows
      foreground runs, pre-update servers). */
  serverSelfUpdate: Schema.optionalKey(ServerSelfUpdateCapability),
});
export type ExecutionEnvironmentCapabilities = typeof ExecutionEnvironmentCapabilities.Type;

export const ExecutionEnvironmentDescriptor = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  platform: ExecutionEnvironmentPlatform,
  serverVersion: TrimmedNonEmptyString,
  capabilities: ExecutionEnvironmentCapabilities,
});
export type ExecutionEnvironmentDescriptor = typeof ExecutionEnvironmentDescriptor.Type;

export const EnvironmentConnectionState = Schema.Literals([
  "connecting",
  "connected",
  "disconnected",
  "error",
]);
export type EnvironmentConnectionState = typeof EnvironmentConnectionState.Type;

export const RepositoryIdentityLocator = Schema.Struct({
  source: Schema.Literal("git-remote"),
  remoteName: TrimmedNonEmptyString,
  remoteUrl: TrimmedNonEmptyString,
});
export type RepositoryIdentityLocator = typeof RepositoryIdentityLocator.Type;

export const RepositoryIdentity = Schema.Struct({
  canonicalKey: TrimmedNonEmptyString,
  locator: RepositoryIdentityLocator,
  rootPath: Schema.optionalKey(TrimmedNonEmptyString),
  displayName: Schema.optionalKey(TrimmedNonEmptyString),
  provider: Schema.optionalKey(TrimmedNonEmptyString),
  owner: Schema.optionalKey(TrimmedNonEmptyString),
  name: Schema.optionalKey(TrimmedNonEmptyString),
});
export type RepositoryIdentity = typeof RepositoryIdentity.Type;

export const ScopedProjectRef = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
});
export type ScopedProjectRef = typeof ScopedProjectRef.Type;

export const ScopedThreadRef = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type ScopedThreadRef = typeof ScopedThreadRef.Type;

export const ScopedThreadSessionRef = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type ScopedThreadSessionRef = typeof ScopedThreadSessionRef.Type;
