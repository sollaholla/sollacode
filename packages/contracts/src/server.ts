import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ServerOutOfMemoryExit } from "./desktopBootstrap.ts";
import { ExecutionEnvironmentDescriptor, ServerSelfUpdateMethod } from "./environment.ts";
import { ServerAuthDescriptor } from "./auth.ts";
import {
  CommandId,
  MessageId,
  ForwardCompatibleArray,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  KeybindingCommand,
  KeybindingValue,
  KeybindingWhen,
  ResolvedKeybindingsConfig,
} from "./keybindings.ts";
import { EditorId } from "./editor.ts";
import { ModelCapabilities } from "./model.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { GlobalStandingRules, ServerSettings } from "./settings.ts";

const KeybindingsMalformedConfigIssue = Schema.Struct({
  kind: Schema.Literal("keybindings.malformed-config"),
  message: TrimmedNonEmptyString,
});

const KeybindingsInvalidEntryIssue = Schema.Struct({
  kind: Schema.Literal("keybindings.invalid-entry"),
  message: TrimmedNonEmptyString,
  index: Schema.Number,
});

export const ServerConfigIssue = Schema.Union([
  KeybindingsMalformedConfigIssue,
  KeybindingsInvalidEntryIssue,
]);
export type ServerConfigIssue = typeof ServerConfigIssue.Type;

// Issue kinds grow over time; older clients must not fail the whole config
// decode over a kind they cannot render.
const ServerConfigIssues = ForwardCompatibleArray(ServerConfigIssue);

export const ServerProviderState = Schema.Literals(["ready", "warning", "error", "disabled"]);
export type ServerProviderState = typeof ServerProviderState.Type;

export const ServerProviderAuthStatus = Schema.Literals([
  "authenticated",
  "unauthenticated",
  "unknown",
]);
export type ServerProviderAuthStatus = typeof ServerProviderAuthStatus.Type;

export const ServerProviderAuth = Schema.Struct({
  status: ServerProviderAuthStatus,
  recovery: Schema.optional(Schema.Literal("repair-required")),
  type: Schema.optional(TrimmedNonEmptyString),
  label: Schema.optional(TrimmedNonEmptyString),
  email: Schema.optional(TrimmedNonEmptyString),
  /**
   * The command that signs this CLI in or switches its account, when the
   * provider has one.
   *
   * A CLI sign-in is interactive - it prints a device code, or opens a browser
   * and waits - so the app cannot run it fire-and-forget the way it runs an
   * install. Carrying the exact command lets the card show it, which is the
   * difference between "not signed in" and knowing what to do about it on a
   * machine with no terminal in front of you.
   */
  signInCommand: Schema.optional(TrimmedNonEmptyString),
});
export type ServerProviderAuth = typeof ServerProviderAuth.Type;

/**
 * Why a provider is offering no models, when the reason is actionable.
 *
 * An empty model list on its own is indistinguishable from a provider that is
 * merely still probing, so the picker drew a blank pane and left the person to
 * guess. The states here are the two that a person can actually resolve, and
 * `url` is what the UI turns into a working link.
 */
export const ServerProviderModelAccess = Schema.Struct({
  state: Schema.Literals(["signed-out", "no-plan"]),
  detail: TrimmedNonEmptyString,
  url: Schema.optional(TrimmedNonEmptyString),
});
export type ServerProviderModelAccess = typeof ServerProviderModelAccess.Type;

export const ServerProviderModel = Schema.Struct({
  slug: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  shortName: Schema.optional(TrimmedNonEmptyString),
  subProvider: Schema.optional(TrimmedNonEmptyString),
  isCustom: Schema.Boolean,
  isDefault: Schema.optional(Schema.Boolean),
  capabilities: Schema.NullOr(ModelCapabilities),
});
export type ServerProviderModel = typeof ServerProviderModel.Type;

export const ServerProviderSlashCommandInput = Schema.Struct({
  hint: TrimmedNonEmptyString,
});
export type ServerProviderSlashCommandInput = typeof ServerProviderSlashCommandInput.Type;

export const ServerProviderSlashCommand = Schema.Struct({
  name: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
  input: Schema.optional(ServerProviderSlashCommandInput),
});
export type ServerProviderSlashCommand = typeof ServerProviderSlashCommand.Type;

export const ServerProviderSkill = Schema.Struct({
  name: TrimmedNonEmptyString,
  description: Schema.optional(TrimmedNonEmptyString),
  path: TrimmedNonEmptyString,
  scope: Schema.optional(TrimmedNonEmptyString),
  enabled: Schema.Boolean,
  displayName: Schema.optional(TrimmedNonEmptyString),
  shortDescription: Schema.optional(TrimmedNonEmptyString),
});
export type ServerProviderSkill = typeof ServerProviderSkill.Type;

/**
 * Availability of a configured provider instance from the runtime's POV.
 *
 *  - `available` — the build ships this driver and an instance is wired
 *    up. Default for legacy snapshots produced from the closed
 *    `ServerSettings.providers` map.
 *  - `unavailable` — the user's `ServerSettings.providerInstances` (or a
 *    persisted thread / session binding) references a driver this build
 *    doesn't ship. Common after rolling back from a fork or PR branch
 *    that introduced a new driver. The snapshot is preserved so the UI
 *    can render "missing driver" affordances and so the data round-trips
 *    when the user moves back to the fork.
 *
 * Snapshots with `availability: "unavailable"` MUST set
 * `installed: false` and `enabled: false`; the runtime refuses turn
 * starts against them with a structured error.
 */
export const ServerProviderAvailability = Schema.Literals(["available", "unavailable"]);
export type ServerProviderAvailability = typeof ServerProviderAvailability.Type;

export const ServerProviderContinuation = Schema.Struct({
  groupKey: TrimmedNonEmptyString,
});
export type ServerProviderContinuation = typeof ServerProviderContinuation.Type;

export const ServerProviderVersionAdvisoryStatus = Schema.Literals([
  "unknown",
  "current",
  "behind_latest",
]);
export type ServerProviderVersionAdvisoryStatus = typeof ServerProviderVersionAdvisoryStatus.Type;

/**
 * How a provider's CLI would be taken off its host, worked out from where the
 * CLI actually is. The client shows it before asking the person to confirm;
 * the server works it out again when it runs.
 *
 * - `command`: the package manager that owns the install removes it.
 * - `files`: the vendor's own installer put these there, and they are removed.
 * - `manual`: Solla cannot tell how it was installed, so it will not guess.
 *   `paths` says where the CLI is.
 */
export const ServerProviderUninstallPlan = Schema.Struct({
  kind: Schema.Literals(["command", "files", "manual"]),
  command: Schema.NullOr(TrimmedNonEmptyString),
  paths: Schema.Array(TrimmedNonEmptyString),
});
export type ServerProviderUninstallPlan = typeof ServerProviderUninstallPlan.Type;

export const ServerProviderVersionAdvisory = Schema.Struct({
  status: ServerProviderVersionAdvisoryStatus,
  currentVersion: Schema.NullOr(TrimmedNonEmptyString),
  latestVersion: Schema.NullOr(TrimmedNonEmptyString),
  updateCommand: Schema.NullOr(TrimmedNonEmptyString),
  canUpdate: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Command that installs the CLI from scratch, when the host can run one. */
  installCommand: Schema.NullOr(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  canInstall: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Null when the CLI was not found, or the host is too old to say. */
  uninstall: Schema.NullOr(ServerProviderUninstallPlan).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  checkedAt: Schema.NullOr(IsoDateTime),
  message: Schema.NullOr(TrimmedNonEmptyString),
});
export type ServerProviderVersionAdvisory = typeof ServerProviderVersionAdvisory.Type;

export const ServerProviderUpdateStatus = Schema.Literals([
  "idle",
  "queued",
  "running",
  "succeeded",
  "failed",
  "unchanged",
]);
export type ServerProviderUpdateStatus = typeof ServerProviderUpdateStatus.Type;

/** Which one-click maintenance command a client is asking the server to run. */
export const ServerProviderMaintenanceAction = Schema.Literals(["update", "install", "uninstall"]);
export type ServerProviderMaintenanceAction = typeof ServerProviderMaintenanceAction.Type;

export const ServerProviderUpdateState = Schema.Struct({
  status: ServerProviderUpdateStatus,
  startedAt: Schema.NullOr(IsoDateTime),
  finishedAt: Schema.NullOr(IsoDateTime),
  message: Schema.NullOr(TrimmedNonEmptyString),
  output: Schema.NullOr(Schema.String.check(Schema.isMaxLength(10_000))),
});
export type ServerProviderUpdateState = typeof ServerProviderUpdateState.Type;

/** Runtime features negotiated from an external provider bridge descriptor. */
export const ServerProviderRuntimeCapabilities = Schema.Struct({
  taskStop: Schema.Boolean,
  textGeneration: Schema.Boolean,
  threadRollback: Schema.Boolean,
  threadFork: Schema.Boolean,
  modelSwitchRequiresNewThread: Schema.Boolean,
});
export type ServerProviderRuntimeCapabilities = typeof ServerProviderRuntimeCapabilities.Type;

/** One shared Claude file that an account folder keeps its own version of. */
export const ServerProviderSeparateAccountFile = Schema.Struct({
  /** Name only ("CLAUDE.md"), never a path. */
  file: TrimmedNonEmptyString,
  /** When this difference began; the same until it is resolved. */
  since: IsoDateTime,
});
export type ServerProviderSeparateAccountFile = typeof ServerProviderSeparateAccountFile.Type;

export const PROVIDER_PAST_ACCOUNT_LIMIT = 10;
export const PROVIDER_PAST_ACCOUNT_WINDOW_LIMIT = 16;
export const PROVIDER_ACCOUNT_HISTORY_IMPORT_LIMIT = 64;

const PastAccountText = TrimmedNonEmptyString.check(Schema.isMaxLength(200));
/** Long enough for any valid email address (RFC 5321 allows 320). */
const PastAccountEmail = TrimmedNonEmptyString.check(Schema.isMaxLength(320));

/** One limit as it stood when a past account's usage was last read. */
export const ServerProviderPastAccountWindow = Schema.Struct({
  key: PastAccountText,
  label: PastAccountText,
  /** Null when the provider reports a balance rather than a share of a limit. */
  usedPercent: Schema.NullOr(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
  /** Epoch milliseconds. Once this has passed, `usedPercent` no longer holds. */
  resetAt: Schema.NullOr(Schema.Finite.check(Schema.isGreaterThan(0))),
  detail: Schema.optionalKey(PastAccountText),
});
export type ServerProviderPastAccountWindow = typeof ServerProviderPastAccountWindow.Type;

const PastAccountWindows = Schema.Array(ServerProviderPastAccountWindow).check(
  Schema.isMaxLength(PROVIDER_PAST_ACCOUNT_WINDOW_LIMIT),
);

/**
 * An account this provider was signed in to before the current one. History
 * only: it can't be used without signing in again, and its usage must never
 * be read as the current account's.
 */
export const ServerProviderPastAccount = Schema.Struct({
  /** Opaque; names the account without repeating its email. */
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  email: PastAccountEmail,
  plan: Schema.optionalKey(PastAccountText),
  windows: PastAccountWindows,
  /** When `windows` was read; null when no usage was ever read. */
  usageReportedAt: Schema.NullOr(IsoDateTime),
  /** The last check that found this account signed in. */
  lastSignedInAt: IsoDateTime,
});
export type ServerProviderPastAccount = typeof ServerProviderPastAccount.Type;

export const ServerProvider = Schema.Struct({
  // Routing key for the configured instance this snapshot represents. This
  // is the only stable identity consumers may use for provider routing.
  instanceId: ProviderInstanceId,
  // Open driver kind slug that selects the implementation handling this
  // instance. It is metadata/capability context, not a routing key.
  driver: ProviderDriverKind,
  displayName: Schema.optional(TrimmedNonEmptyString),
  accentColor: Schema.optional(TrimmedNonEmptyString),
  badgeLabel: Schema.optional(TrimmedNonEmptyString),
  continuation: Schema.optional(ServerProviderContinuation),
  showInteractionModeToggle: Schema.optional(Schema.Boolean),
  supportsLiveSteering: Schema.optionalKey(Schema.Boolean),
  requiresNewThreadForModelChange: Schema.optional(Schema.Boolean),
  enabled: Schema.Boolean,
  installed: Schema.Boolean,
  version: Schema.NullOr(TrimmedNonEmptyString),
  status: ServerProviderState,
  auth: ServerProviderAuth,
  /** Set only when the provider serves no usable models for a reason the person can fix. */
  modelAccess: Schema.optional(ServerProviderModelAccess),
  checkedAt: IsoDateTime,
  message: Schema.optional(TrimmedNonEmptyString),
  // Latest account-level usage snapshot reported by a provider health probe.
  // This is quota metadata only; producers must never place auth material here.
  accountUsage: Schema.optional(Schema.Unknown),
  accountUsageReportedAt: Schema.optional(IsoDateTime),
  // Opaque account fingerprint for providers without public account IDs.
  // Changing credentials must not reuse the previous account's cached usage.
  accountUsageIdentity: Schema.optional(TrimmedNonEmptyString),
  /**
   * Whether this instance can sign in / switch accounts from inside the app.
   *
   * Mirrors the driver's `accountAuth` capability. The UI used to hardcode a
   * driver list to answer this, which meant a driver that gained the
   * capability kept being told to go and run a terminal command.
   */
  supportsAccountSwitch: Schema.optional(Schema.Boolean),
  /**
   * Files this account no longer takes from the shared Claude folder, because
   * they were edited in the account's own folder. Omitted when there are none.
   */
  separateAccountFiles: Schema.optionalKey(Schema.Array(ServerProviderSeparateAccountFile)),
  accountUsageStatus: Schema.optional(
    Schema.Struct({
      state: Schema.Literals(["available", "unavailable", "unsupported", "error"]),
      message: Schema.optional(TrimmedNonEmptyString),
    }),
  ),
  // Optional for back-compat: every legacy producer omits this field and
  // an absent value is interpreted as `"available"` by consumers (see
  // `isProviderAvailable`). New `ProviderInstanceRegistry` outputs set it
  // explicitly so the UI can render unavailable shadows from
  // `ServerSettings.providerInstances`.
  availability: Schema.optional(ServerProviderAvailability),
  // Human-readable reason populated when `availability === "unavailable"`.
  // Surfaces in the UI alongside the missing-driver affordance.
  unavailableReason: Schema.optional(TrimmedNonEmptyString),
  models: Schema.Array(ServerProviderModel),
  slashCommands: Schema.Array(ServerProviderSlashCommand).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  skills: Schema.Array(ServerProviderSkill).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  versionAdvisory: Schema.optionalKey(ServerProviderVersionAdvisory),
  updateState: Schema.optionalKey(ServerProviderUpdateState),
  /** Progress of the last one-click install, shaped like `updateState`. */
  installState: Schema.optionalKey(ServerProviderUpdateState),
  /** Progress of the last uninstall, shaped like `updateState`. */
  uninstallState: Schema.optionalKey(ServerProviderUpdateState),
  /** Present when a provider exposes an explicit runtime capability contract. */
  runtimeCapabilities: Schema.optionalKey(ServerProviderRuntimeCapabilities),
  /**
   * Accounts used here before the current one, most recently used first. Always
   * sent (even empty) for providers that hold one login at a time; absent for
   * providers with a login list of their own, and from hosts that predate it.
   */
  pastAccounts: Schema.optionalKey(Schema.Array(ServerProviderPastAccount)),
  /**
   * When another login's time here ended: the current one was first seen then,
   * or one without an email signed out. Set for logins without an email too.
   * Usage reported by work that began earlier belongs to the previous login.
   */
  accountSince: Schema.optionalKey(IsoDateTime),
});
export type ServerProvider = typeof ServerProvider.Type;

export const ServerProviders = Schema.Array(ServerProvider);
export type ServerProviders = typeof ServerProviders.Type;

/**
 * The parts of a provider snapshot that move on every health check or usage
 * tick while the rest (model catalogue, slash commands, skills: most of its
 * bytes) stays put. A change confined to these can travel as a patch; a change
 * to anything else, including one of these being removed, sends the provider
 * in full, so a field added to `ServerProvider` later is never stale by default.
 */
export const SERVER_PROVIDER_VOLATILE_FIELDS = [
  "checkedAt",
  "accountUsage",
  "accountUsageReportedAt",
  "accountUsageStatus",
  "versionAdvisory",
] as const;

export const ServerProviderVolatilePatch = Schema.Struct({
  instanceId: ServerProvider.fields.instanceId,
  checkedAt: ServerProvider.fields.checkedAt,
  accountUsage: ServerProvider.fields.accountUsage,
  accountUsageReportedAt: ServerProvider.fields.accountUsageReportedAt,
  accountUsageStatus: ServerProvider.fields.accountUsageStatus,
  versionAdvisory: ServerProvider.fields.versionAdvisory,
});
export type ServerProviderVolatilePatch = typeof ServerProviderVolatilePatch.Type;

export const ServerObservability = Schema.Struct({
  logsDirectoryPath: TrimmedNonEmptyString,
  localTracingEnabled: Schema.Boolean,
  otlpTracesUrl: Schema.optional(TrimmedNonEmptyString),
  otlpTracesEnabled: Schema.Boolean,
  otlpMetricsUrl: Schema.optional(TrimmedNonEmptyString),
  otlpMetricsEnabled: Schema.Boolean,
});
export type ServerObservability = typeof ServerObservability.Type;

export const ServerTraceDiagnosticsErrorKind = Schema.Literals([
  "trace-file-not-found",
  "trace-file-read-failed",
]);
export type ServerTraceDiagnosticsErrorKind = typeof ServerTraceDiagnosticsErrorKind.Type;

export const ServerTraceDiagnosticsSpanSummary = Schema.Struct({
  name: TrimmedNonEmptyString,
  count: NonNegativeInt,
  failureCount: NonNegativeInt,
  totalDurationMs: Schema.Number,
  averageDurationMs: Schema.Number,
  maxDurationMs: Schema.Number,
});
export type ServerTraceDiagnosticsSpanSummary = typeof ServerTraceDiagnosticsSpanSummary.Type;

export const ServerTraceDiagnosticsFailureSummary = Schema.Struct({
  name: TrimmedNonEmptyString,
  cause: TrimmedNonEmptyString,
  count: NonNegativeInt,
  lastSeenAt: Schema.DateTimeUtc,
  traceId: TrimmedNonEmptyString,
  spanId: TrimmedNonEmptyString,
});
export type ServerTraceDiagnosticsFailureSummary = typeof ServerTraceDiagnosticsFailureSummary.Type;

export const ServerTraceDiagnosticsRecentFailure = Schema.Struct({
  name: TrimmedNonEmptyString,
  cause: TrimmedNonEmptyString,
  durationMs: Schema.Number,
  endedAt: Schema.DateTimeUtc,
  traceId: TrimmedNonEmptyString,
  spanId: TrimmedNonEmptyString,
});
export type ServerTraceDiagnosticsRecentFailure = typeof ServerTraceDiagnosticsRecentFailure.Type;

export const ServerTraceDiagnosticsSpanOccurrence = Schema.Struct({
  name: TrimmedNonEmptyString,
  durationMs: Schema.Number,
  endedAt: Schema.DateTimeUtc,
  traceId: TrimmedNonEmptyString,
  spanId: TrimmedNonEmptyString,
});
export type ServerTraceDiagnosticsSpanOccurrence = typeof ServerTraceDiagnosticsSpanOccurrence.Type;

export const ServerTraceDiagnosticsLogEvent = Schema.Struct({
  spanName: TrimmedNonEmptyString,
  level: TrimmedNonEmptyString,
  message: TrimmedNonEmptyString,
  seenAt: Schema.DateTimeUtc,
  traceId: TrimmedNonEmptyString,
  spanId: TrimmedNonEmptyString,
});
export type ServerTraceDiagnosticsLogEvent = typeof ServerTraceDiagnosticsLogEvent.Type;

export const ServerTraceDiagnosticsResult = Schema.Struct({
  traceFilePath: TrimmedNonEmptyString,
  scannedFilePaths: Schema.Array(TrimmedNonEmptyString),
  readAt: Schema.DateTimeUtc,
  recordCount: NonNegativeInt,
  parseErrorCount: NonNegativeInt,
  firstSpanAt: Schema.Option(Schema.DateTimeUtc),
  lastSpanAt: Schema.Option(Schema.DateTimeUtc),
  failureCount: NonNegativeInt,
  interruptionCount: NonNegativeInt,
  slowSpanThresholdMs: NonNegativeInt,
  slowSpanCount: NonNegativeInt,
  logLevelCounts: Schema.Record(TrimmedNonEmptyString, NonNegativeInt),
  topSpansByCount: Schema.Array(ServerTraceDiagnosticsSpanSummary),
  slowestSpans: Schema.Array(ServerTraceDiagnosticsSpanOccurrence),
  commonFailures: Schema.Array(ServerTraceDiagnosticsFailureSummary),
  latestFailures: Schema.Array(ServerTraceDiagnosticsRecentFailure),
  latestWarningAndErrorLogs: Schema.Array(ServerTraceDiagnosticsLogEvent),
  partialFailure: Schema.Option(Schema.Boolean),
  error: Schema.Option(
    Schema.Struct({
      kind: ServerTraceDiagnosticsErrorKind,
      message: TrimmedNonEmptyString,
    }),
  ),
});
export type ServerTraceDiagnosticsResult = typeof ServerTraceDiagnosticsResult.Type;

export const ServerProcessSignal = Schema.Literals(["SIGINT", "SIGKILL"]);
export type ServerProcessSignal = typeof ServerProcessSignal.Type;

export const ServerProcessDiagnosticsEntry = Schema.Struct({
  pid: PositiveInt,
  startTimeMs: NonNegativeInt,
  ppid: NonNegativeInt,
  pgid: Schema.Option(Schema.Int),
  status: TrimmedNonEmptyString,
  cpuPercent: Schema.Number,
  rssBytes: NonNegativeInt,
  elapsed: TrimmedNonEmptyString,
  command: TrimmedNonEmptyString,
  depth: NonNegativeInt,
  childPids: Schema.Array(PositiveInt),
});
export type ServerProcessDiagnosticsEntry = typeof ServerProcessDiagnosticsEntry.Type;

export const ServerProcessDiagnosticsResult = Schema.Struct({
  serverPid: PositiveInt,
  readAt: Schema.DateTimeUtc,
  processCount: NonNegativeInt,
  totalRssBytes: NonNegativeInt,
  totalCpuPercent: Schema.Number,
  processes: Schema.Array(ServerProcessDiagnosticsEntry),
  error: Schema.Option(
    Schema.Struct({
      message: TrimmedNonEmptyString,
    }),
  ),
});
export type ServerProcessDiagnosticsResult = typeof ServerProcessDiagnosticsResult.Type;

export const ServerProcessResourceHistoryInput = Schema.Struct({
  windowMs: NonNegativeInt,
  bucketMs: NonNegativeInt,
});
export type ServerProcessResourceHistoryInput = typeof ServerProcessResourceHistoryInput.Type;

export const ServerProcessResourceHistoryBucket = Schema.Struct({
  startedAt: Schema.DateTimeUtc,
  endedAt: Schema.DateTimeUtc,
  avgCpuPercent: Schema.Number,
  maxCpuPercent: Schema.Number,
  maxRssBytes: NonNegativeInt,
  maxProcessCount: NonNegativeInt,
});
export type ServerProcessResourceHistoryBucket = typeof ServerProcessResourceHistoryBucket.Type;

export const ServerProcessResourceHistorySummary = Schema.Struct({
  processKey: TrimmedNonEmptyString,
  pid: PositiveInt,
  ppid: NonNegativeInt,
  command: TrimmedNonEmptyString,
  depth: NonNegativeInt,
  isServerRoot: Schema.Boolean,
  firstSeenAt: Schema.DateTimeUtc,
  lastSeenAt: Schema.DateTimeUtc,
  currentCpuPercent: Schema.Number,
  avgCpuPercent: Schema.Number,
  maxCpuPercent: Schema.Number,
  cpuSecondsApprox: Schema.Number,
  currentRssBytes: NonNegativeInt,
  maxRssBytes: NonNegativeInt,
  sampleCount: NonNegativeInt,
});
export type ServerProcessResourceHistorySummary = typeof ServerProcessResourceHistorySummary.Type;

export const ServerProcessResourceHistoryFailureTag = Schema.Literals([
  "ProcessDiagnosticsQueryTimeoutError",
  "ProcessDiagnosticsQueryFailedError",
  "ProcessDiagnosticsServerProcessSignalError",
  "ProcessDiagnosticsNotDescendantError",
  "ProcessDiagnosticsSignalFailedError",
]);
export type ServerProcessResourceHistoryFailureTag =
  typeof ServerProcessResourceHistoryFailureTag.Type;

export const ServerProcessResourceHistoryResult = Schema.Struct({
  readAt: Schema.DateTimeUtc,
  windowMs: NonNegativeInt,
  bucketMs: NonNegativeInt,
  sampleIntervalMs: NonNegativeInt,
  retainedSampleCount: NonNegativeInt,
  totalCpuSecondsApprox: Schema.Number,
  buckets: Schema.Array(ServerProcessResourceHistoryBucket),
  topProcesses: Schema.Array(ServerProcessResourceHistorySummary),
  error: Schema.Option(
    Schema.Struct({
      failureTag: ServerProcessResourceHistoryFailureTag,
      message: TrimmedNonEmptyString,
    }),
  ),
});
export type ServerProcessResourceHistoryResult = typeof ServerProcessResourceHistoryResult.Type;

export const ServerSignalProcessInput = Schema.Struct({
  pid: PositiveInt,
  startTimeMs: NonNegativeInt,
  signal: ServerProcessSignal,
});
export type ServerSignalProcessInput = typeof ServerSignalProcessInput.Type;

export const ServerSignalProcessResult = Schema.Struct({
  pid: PositiveInt,
  signal: ServerProcessSignal,
  signaled: Schema.Boolean,
  message: Schema.Option(TrimmedNonEmptyString),
});
export type ServerSignalProcessResult = typeof ServerSignalProcessResult.Type;

export const HostRepairStartInput = Schema.Struct({
  sourceThreadId: ThreadId,
});
export type HostRepairStartInput = typeof HostRepairStartInput.Type;

export const StorageCleanupStartInput = Schema.Struct({
  commandId: CommandId,
  threadId: ThreadId,
  messageId: MessageId,
});
export type StorageCleanupStartInput = typeof StorageCleanupStartInput.Type;

export const StorageCleanupStartResult = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
});

export const StorageCleanupAskChatsInput = Schema.Struct({ commandId: CommandId });
export type StorageCleanupAskChatsInput = typeof StorageCleanupAskChatsInput.Type;

export const StorageCleanupAskChatsResult = Schema.Struct({
  requested: NonNegativeInt,
  skipped: NonNegativeInt,
  failed: NonNegativeInt,
});
export type StorageCleanupAskChatsResult = typeof StorageCleanupAskChatsResult.Type;

export class StorageCleanupStartError extends Schema.TaggedErrorClass<StorageCleanupStartError>()(
  "StorageCleanupStartError",
  { detail: TrimmedNonEmptyString },
) {
  override get message(): string {
    return `Could not start storage cleanup: ${this.detail}`;
  }
}

/** How the last database compaction ended. "interrupted" means the server
    stopped part way; the original database was kept. */
export const DatabaseCompactionOutcome = Schema.Literals([
  "compacted",
  "skipped",
  "failed",
  "interrupted",
]);
export type DatabaseCompactionOutcome = typeof DatabaseCompactionOutcome.Type;

export const DatabaseCompactionResult = Schema.Struct({
  outcome: DatabaseCompactionOutcome,
  startedAt: IsoDateTime,
  finishedAt: IsoDateTime,
  /** Null when the run was cut short and its length is unknown. */
  durationMs: Schema.NullOr(NonNegativeInt),
  /** The database and its write-ahead log before the run. */
  beforeBytes: NonNegativeInt,
  /** The compacted file; null unless the outcome is "compacted". */
  afterBytes: Schema.NullOr(NonNegativeInt),
  /** Why it was skipped, failed, or stopped, written for a person. */
  reason: Schema.NullOr(Schema.String),
});
export type DatabaseCompactionResult = typeof DatabaseCompactionResult.Type;

/** Why a start left a scheduled compaction for the next one. */
export const DatabaseCompactionDeferral = Schema.Literals(["update-launch"]);
export type DatabaseCompactionDeferral = typeof DatabaseCompactionDeferral.Type;

export const DatabaseCompactionSchedule = Schema.Struct({
  requestedAt: IsoDateTime,
  deferredAt: Schema.NullOr(IsoDateTime),
  deferredReason: Schema.NullOr(DatabaseCompactionDeferral),
});
export type DatabaseCompactionSchedule = typeof DatabaseCompactionSchedule.Type;

/**
 * One environment's `state.sqlite`, read from SQLite's own page counters, plus
 * whether a compaction is scheduled for its next start and how the last one
 * went. Free pages are space SQLite reuses but never returns to the disk.
 */
/** SQLite's auto_vacuum mode. "incremental" lets free pages be returned to the
    disk while the server runs; a compaction switches a database to it. */
export const DatabaseAutoVacuum = Schema.Literals(["none", "full", "incremental"]);
export type DatabaseAutoVacuum = typeof DatabaseAutoVacuum.Type;

export const DatabaseStorageStatus = Schema.Struct({
  fileBytes: NonNegativeInt,
  walBytes: NonNegativeInt,
  pageSize: PositiveInt,
  pageCount: NonNegativeInt,
  freePageCount: NonNegativeInt,
  /** Pages holding data: roughly the size after compaction. */
  liveBytes: NonNegativeInt,
  reclaimableBytes: NonNegativeInt,
  /** Free disk a compaction needs on the database's volume. */
  requiredFreeBytes: NonNegativeInt,
  /** Free disk on that volume now; null when the host cannot say. */
  availableDiskBytes: Schema.NullOr(NonNegativeInt),
  estimatedSeconds: NonNegativeInt,
  scheduled: Schema.NullOr(DatabaseCompactionSchedule),
  lastResult: Schema.NullOr(DatabaseCompactionResult),
  /** Present exactly when the server answers server.reclaimDatabaseSpace;
      clients offer "Reclaim now" only then. */
  autoVacuum: Schema.optionalKey(DatabaseAutoVacuum),
});
export type DatabaseStorageStatus = typeof DatabaseStorageStatus.Type;

/**
 * One run of server.reclaimDatabaseSpace: the write-ahead log checkpointed and
 * truncated and, on an incremental database, free pages returned to the disk
 * for up to the run's time budget. Never removes rows.
 */
export const DatabaseReclaimResult = Schema.Struct({
  /** The database and its write-ahead log before and after the run. */
  beforeBytes: NonNegativeInt,
  afterBytes: NonNegativeInt,
  /** Free pages returned to the disk, in bytes. */
  reclaimedBytes: NonNegativeInt,
  /** Free space still inside the file. */
  remainingFreeBytes: NonNegativeInt,
  /** False when free pages remain that another run could return: the time
      budget ran out or the server's own writes kept the lock. Always true on
      a database that is not incremental, where only compaction helps. */
  complete: Schema.Boolean,
  /** False when a reader kept the write-ahead log from being truncated. */
  walTruncated: Schema.Boolean,
  status: DatabaseStorageStatus,
});
export type DatabaseReclaimResult = typeof DatabaseReclaimResult.Type;

export const CHAT_HISTORY_MAX_DAYS = 3_650;
export const ChatHistoryCleanupPreviewInput = Schema.Struct({
  days: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: CHAT_HISTORY_MAX_DAYS })),
});
export const ChatHistoryCleanupInput = Schema.Struct({
  previewId: TrimmedNonEmptyString.check(Schema.isMaxLength(36)),
});
export const ChatHistoryCleanupPreview = Schema.Struct({
  previewId: ChatHistoryCleanupInput.fields.previewId,
  chatCount: NonNegativeInt,
  estimatedDatabaseBytes: NonNegativeInt,
  estimatedAttachmentBytes: NonNegativeInt,
});
export type ChatHistoryCleanupPreview = typeof ChatHistoryCleanupPreview.Type;
export const ChatHistoryCleanupResult = Schema.Struct({
  deletedCount: NonNegativeInt,
  skippedCount: NonNegativeInt,
});
export type ChatHistoryCleanupResult = typeof ChatHistoryCleanupResult.Type;

export class ChatHistoryCleanupError extends Schema.TaggedErrorClass<ChatHistoryCleanupError>()(
  "ChatHistoryCleanupError",
  { message: TrimmedNonEmptyString },
) {}

export class DatabaseStorageError extends Schema.TaggedErrorClass<DatabaseStorageError>()(
  "DatabaseStorageError",
  { detail: TrimmedNonEmptyString },
) {
  override get message(): string {
    return `Could not read or change database compaction: ${this.detail}`;
  }
}

/**
 * Whether the backup worktrees folder can take worktrees now. Never names the
 * folder; `noAccess` answers a session that may not see or change the setting.
 */
export const BackupWorktreesStatus = Schema.Union([
  Schema.Struct({ state: Schema.Literal("noAccess") }),
  Schema.Struct({ state: Schema.Literal("notSet") }),
  /** `freeBytes` is `null` when the drive does not say. */
  Schema.Struct({ state: Schema.Literal("ready"), freeBytes: Schema.NullOr(NonNegativeInt) }),
  Schema.Struct({ state: Schema.Literal("notConnected") }),
  /** The folder is gone, or its drive is away and this host cannot tell. */
  Schema.Struct({ state: Schema.Literal("missing") }),
  Schema.Struct({ state: Schema.Literal("unusable"), reason: TrimmedNonEmptyString }),
]);
export type BackupWorktreesStatus = typeof BackupWorktreesStatus.Type;

export const NativeGlobalRulesSource = Schema.Literals(["claudeAgent", "codex", "antigravity"]);
export type NativeGlobalRulesSource = typeof NativeGlobalRulesSource.Type;

export const NativeGlobalRulesFileState = Schema.Literals([
  "present",
  "empty",
  "missing",
  "unreadable",
]);
export type NativeGlobalRulesFileState = typeof NativeGlobalRulesFileState.Type;

/**
 * Path-free, content-free summary of one native CLI global rules file on the
 * host (`Claude (CLAUDE.md)`, `Codex (AGENTS.md)`, `Antigravity (GEMINI.md)`).
 */
export const GlobalStandingRulesNativeFileStatus = Schema.Struct({
  source: NativeGlobalRulesSource,
  state: NativeGlobalRulesFileState,
  byteLength: NonNegativeInt,
  truncated: Schema.Boolean,
  contentHash: Schema.NullOr(TrimmedNonEmptyString),
  differsFromOthers: Schema.Boolean,
});
export type GlobalStandingRulesNativeFileStatus = typeof GlobalStandingRulesNativeFileStatus.Type;

export const GlobalStandingRulesStatus = Schema.Union([
  Schema.Struct({ state: Schema.Literal("noAccess") }),
  Schema.Struct({
    state: Schema.Literal("ready"),
    files: Schema.Array(GlobalStandingRulesNativeFileStatus),
    hasDrift: Schema.Boolean,
    activeFallbackSource: Schema.NullOr(NativeGlobalRulesSource),
  }),
]);
export type GlobalStandingRulesStatus = typeof GlobalStandingRulesStatus.Type;

export const GlobalStandingRulesImportInput = Schema.Struct({
  source: NativeGlobalRulesSource,
});
export type GlobalStandingRulesImportInput = typeof GlobalStandingRulesImportInput.Type;

export const GlobalStandingRulesImportResult = Schema.Struct({
  source: NativeGlobalRulesSource,
  content: GlobalStandingRules,
  truncated: Schema.Boolean,
  originalByteLength: NonNegativeInt,
});
export type GlobalStandingRulesImportResult = typeof GlobalStandingRulesImportResult.Type;

export class GlobalStandingRulesError extends Schema.TaggedErrorClass<GlobalStandingRulesError>()(
  "GlobalStandingRulesError",
  {
    detail: TrimmedNonEmptyString,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export const HostRepairStartResult = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
  projectTitle: TrimmedNonEmptyString,
  workspaceRoot: TrimmedNonEmptyString,
  reusedProject: Schema.Boolean,
  reusedThread: Schema.Boolean,
});
export type HostRepairStartResult = typeof HostRepairStartResult.Type;

export class HostRepairStartError extends Schema.TaggedErrorClass<HostRepairStartError>()(
  "HostRepairStartError",
  {
    detail: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Could not start the host-repair agent: ${this.detail}`;
  }
}

export const CodexResetFeedStatusState = Schema.Literals(["disabled", "idle", "ok", "error"]);
export type CodexResetFeedStatusState = typeof CodexResetFeedStatusState.Type;

export const CodexResetFeedStatus = Schema.Struct({
  state: CodexResetFeedStatusState,
  handles: Schema.Array(TrimmedNonEmptyString),
  lastCheckedAt: Schema.optionalKey(IsoDateTime),
  lastSuccessAt: Schema.optionalKey(IsoDateTime),
  lastSource: Schema.optionalKey(TrimmedNonEmptyString),
  lastError: Schema.optionalKey(TrimmedNonEmptyString),
  consecutiveFailures: NonNegativeInt,
});
export type CodexResetFeedStatus = typeof CodexResetFeedStatus.Type;

export const SollaToolMentionEntry = Schema.Struct({
  category: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  summary: Schema.String,
});
export type SollaToolMentionEntry = typeof SollaToolMentionEntry.Type;

export const ServerConfig = Schema.Struct({
  /** Catalog for composer autocomplete. Invocation remains scoped to the current chat. */
  sollaToolMentions: Schema.optionalKey(Schema.Array(SollaToolMentionEntry)),
  /** Host can create cleanup threads in its own maintenance workspace. */
  storageCleanupThreads: Schema.optionalKey(Schema.Boolean),
  storageCleanupAskChats: Schema.optionalKey(Schema.Boolean),
  environment: ExecutionEnvironmentDescriptor,
  auth: ServerAuthDescriptor,
  cwd: TrimmedNonEmptyString,
  keybindingsConfigPath: TrimmedNonEmptyString,
  keybindings: ResolvedKeybindingsConfig,
  issues: ServerConfigIssues,
  providers: ServerProviders,
  // Editor ids grow over time; drop ones this build does not know rather than
  // failing the whole config decode.
  availableEditors: ForwardCompatibleArray(EditorId),
  observability: ServerObservability,
  settings: ServerSettings,
  /** Whether shell subscriptions can emit an opt-in catch-up completion marker. */
  shellResumeCompletionMarker: Schema.optionalKey(Schema.Boolean),
  /** Whether shell subscriptions can emit opt-in `thread-pending-work` items. */
  shellPendingWorkUpdates: Schema.optionalKey(Schema.Boolean),
  /** Host supports authentication intent, Claude creation, and scoped provider edits. */
  providerAccountManagement: Schema.optionalKey(Schema.Boolean),
  /** Whether the server runs Vibe boards (`vibe.*` RPCs). */
  vibeBoards: Schema.optionalKey(Schema.Boolean),
  /** Whether Vibe boards store `snoozedUntil`. Older servers ignore it and still report success. */
  vibeBoardSnooze: Schema.optionalKey(Schema.Boolean),
  /** Whether Vibe tickets can hold their merge (`vibe.item.setMergeAfter`). */
  vibeMergeAfter: Schema.optionalKey(Schema.Boolean),
  /** Whether Vibe tickets can be marked as contained in another (`vibe.item.setContainedIn`). */
  vibeContainedIn: Schema.optionalKey(Schema.Boolean),
  /** Whether Vibe tickets can merge together (`vibe.item.setMergeGroup`). */
  vibeMergeGroups: Schema.optionalKey(Schema.Boolean),
  /** Whether a held Vibe ticket can be merged without waiting (`vibe.item.mergeAnyway`). */
  vibeMergeAnyway: Schema.optionalKey(Schema.Boolean),
  /** Whether the owner can go on without what a ticket waits for (`vibe.item.continueAnyway`). */
  vibeContinueAnyway: Schema.optionalKey(Schema.Boolean),
  /** Whether a usage-paused Vibe ticket can switch model and go on (`vibe.item.switchPausedModel`). */
  vibeSwitchPausedModel: Schema.optionalKey(Schema.Boolean),
  /** Whether thread subscriptions can emit an opt-in catch-up completion marker. */
  threadResumeCompletionMarker: Schema.optionalKey(Schema.Boolean),
  /** Live health snapshot for the Codex-only X reset feed watcher. */
  codexResetFeedStatus: Schema.optionalKey(CodexResetFeedStatus),
});
export type ServerConfig = typeof ServerConfig.Type;

const ServerUpsertKeybindingReplaceTarget = Schema.Struct({
  key: KeybindingValue,
  command: KeybindingCommand,
  when: Schema.optional(KeybindingWhen),
});

export const ServerUpsertKeybindingInput = Schema.Struct({
  key: KeybindingValue,
  command: KeybindingCommand,
  when: Schema.optional(KeybindingWhen),
  replace: Schema.optional(ServerUpsertKeybindingReplaceTarget),
});
export type ServerUpsertKeybindingInput = typeof ServerUpsertKeybindingInput.Type;

export const ServerRemoveKeybindingInput = ServerUpsertKeybindingReplaceTarget;
export type ServerRemoveKeybindingInput = typeof ServerRemoveKeybindingInput.Type;

export const ServerUpsertKeybindingResult = Schema.Struct({
  keybindings: ResolvedKeybindingsConfig,
  issues: ServerConfigIssues,
});
export type ServerUpsertKeybindingResult = typeof ServerUpsertKeybindingResult.Type;

export const ServerRemoveKeybindingResult = ServerUpsertKeybindingResult;
export type ServerRemoveKeybindingResult = typeof ServerRemoveKeybindingResult.Type;

export const ServerConfigUpdatedPayload = Schema.Struct({
  issues: ServerConfigIssues,
  providers: ServerProviders,
  settings: Schema.optional(ServerSettings),
});
export type ServerConfigUpdatedPayload = typeof ServerConfigUpdatedPayload.Type;

export const ServerConfigKeybindingsUpdatedPayload = Schema.Struct({
  keybindings: ResolvedKeybindingsConfig,
  issues: ServerConfigIssues,
});
export type ServerConfigKeybindingsUpdatedPayload =
  typeof ServerConfigKeybindingsUpdatedPayload.Type;

export const ServerConfigProviderStatusesPayload = Schema.Struct({
  providers: ServerProviders,
});
export type ServerConfigProviderStatusesPayload = typeof ServerConfigProviderStatusesPayload.Type;

export const ServerConfigSettingsUpdatedPayload = Schema.Struct({
  settings: ServerSettings,
});
export type ServerConfigSettingsUpdatedPayload = typeof ServerConfigSettingsUpdatedPayload.Type;

export const ServerConfigEditorsUpdatedPayload = Schema.Struct({
  availableEditors: ForwardCompatibleArray(EditorId),
});
export type ServerConfigEditorsUpdatedPayload = typeof ServerConfigEditorsUpdatedPayload.Type;

export const CodexResetTweetAlert = Schema.Struct({
  tweetId: TrimmedNonEmptyString,
  handle: TrimmedNonEmptyString,
  authorName: Schema.optional(TrimmedNonEmptyString),
  text: TrimmedNonEmptyString,
  url: TrimmedNonEmptyString,
  publishedAt: Schema.optional(IsoDateTime),
  detectedAt: IsoDateTime,
});
export type CodexResetTweetAlert = typeof CodexResetTweetAlert.Type;

export const ServerConfigCodexResetTweetPayload = Schema.Struct({
  alert: CodexResetTweetAlert,
});
export type ServerConfigCodexResetTweetPayload = typeof ServerConfigCodexResetTweetPayload.Type;

export const ServerConfigCodexResetFeedStatusPayload = Schema.Struct({
  status: CodexResetFeedStatus,
});
export type ServerConfigCodexResetFeedStatusPayload =
  typeof ServerConfigCodexResetFeedStatusPayload.Type;

export const ProviderNewModelEntry = Schema.Struct({
  slug: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
});
export type ProviderNewModelEntry = typeof ProviderNewModelEntry.Type;

export const ProviderNewModelsAlert = Schema.Struct({
  id: TrimmedNonEmptyString,
  providerDriver: ProviderDriverKind,
  providerName: TrimmedNonEmptyString,
  models: Schema.Array(ProviderNewModelEntry).check(Schema.isMinLength(1)),
  detectedAt: IsoDateTime,
});
export type ProviderNewModelsAlert = typeof ProviderNewModelsAlert.Type;

export const ServerConfigProviderNewModelsPayload = Schema.Struct({
  alert: ProviderNewModelsAlert,
});
export type ServerConfigProviderNewModelsPayload = typeof ServerConfigProviderNewModelsPayload.Type;

export const ServerConfigStreamSnapshotEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("snapshot"),
  config: ServerConfig,
});
export type ServerConfigStreamSnapshotEvent = typeof ServerConfigStreamSnapshotEvent.Type;

export const ServerConfigStreamKeybindingsUpdatedEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("keybindingsUpdated"),
  payload: ServerConfigKeybindingsUpdatedPayload,
});
export type ServerConfigStreamKeybindingsUpdatedEvent =
  typeof ServerConfigStreamKeybindingsUpdatedEvent.Type;

/**
 * Sent instead of `providerStatuses` to a subscriber that asked for patches.
 * A full list re-sends every provider's catalogue (about 15 KB on the wire)
 * for a change of a few hundred bytes, several times a minute while agents run.
 */
export const ServerConfigProviderStatusesPatchPayload = Schema.Struct({
  /** Every provider's instance id in display order; a provider missing here was removed. */
  order: Schema.Array(ProviderInstanceId),
  /** Providers that are new, or changed beyond the volatile fields, in full. */
  upserted: ServerProviders,
  /** Providers whose only change is in the volatile fields. */
  volatile: Schema.Array(ServerProviderVolatilePatch),
});
export type ServerConfigProviderStatusesPatchPayload =
  typeof ServerConfigProviderStatusesPatchPayload.Type;

export const ServerConfigStreamProviderStatusesPatchEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("providerStatusesPatch"),
  payload: ServerConfigProviderStatusesPatchPayload,
});
export type ServerConfigStreamProviderStatusesPatchEvent =
  typeof ServerConfigStreamProviderStatusesPatchEvent.Type;

export const ServerConfigStreamProviderStatusesEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("providerStatuses"),
  payload: ServerConfigProviderStatusesPayload,
});
export type ServerConfigStreamProviderStatusesEvent =
  typeof ServerConfigStreamProviderStatusesEvent.Type;

export const ServerConfigStreamSettingsUpdatedEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("settingsUpdated"),
  payload: ServerConfigSettingsUpdatedPayload,
});
export type ServerConfigStreamSettingsUpdatedEvent =
  typeof ServerConfigStreamSettingsUpdatedEvent.Type;

export const ServerConfigStreamEditorsUpdatedEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("editorsUpdated"),
  payload: ServerConfigEditorsUpdatedPayload,
});
export type ServerConfigStreamEditorsUpdatedEvent =
  typeof ServerConfigStreamEditorsUpdatedEvent.Type;

export const ServerConfigStreamCodexResetTweetEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("codexResetTweet"),
  payload: ServerConfigCodexResetTweetPayload,
});
export type ServerConfigStreamCodexResetTweetEvent =
  typeof ServerConfigStreamCodexResetTweetEvent.Type;

export const ServerConfigStreamCodexResetFeedStatusEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("codexResetFeedStatus"),
  payload: ServerConfigCodexResetFeedStatusPayload,
});
export type ServerConfigStreamCodexResetFeedStatusEvent =
  typeof ServerConfigStreamCodexResetFeedStatusEvent.Type;

export const ServerConfigStreamProviderNewModelsEvent = Schema.Struct({
  version: Schema.Literal(1),
  type: Schema.Literal("providerNewModels"),
  payload: ServerConfigProviderNewModelsPayload,
});
export type ServerConfigStreamProviderNewModelsEvent =
  typeof ServerConfigStreamProviderNewModelsEvent.Type;

export const ServerConfigStreamEvent = Schema.Union([
  ServerConfigStreamSnapshotEvent,
  ServerConfigStreamKeybindingsUpdatedEvent,
  ServerConfigStreamProviderStatusesEvent,
  ServerConfigStreamProviderStatusesPatchEvent,
  ServerConfigStreamSettingsUpdatedEvent,
  ServerConfigStreamEditorsUpdatedEvent,
  ServerConfigStreamCodexResetTweetEvent,
  ServerConfigStreamCodexResetFeedStatusEvent,
  ServerConfigStreamProviderNewModelsEvent,
]);
export type ServerConfigStreamEvent = typeof ServerConfigStreamEvent.Type;

export const ServerLifecycleReadyPayload = Schema.Struct({
  at: IsoDateTime,
  environment: ExecutionEnvironmentDescriptor,
});
export type ServerLifecycleReadyPayload = typeof ServerLifecycleReadyPayload.Type;

export const ServerLifecycleWelcomePayload = Schema.Struct({
  environment: ExecutionEnvironmentDescriptor,
  cwd: TrimmedNonEmptyString,
  projectName: TrimmedNonEmptyString,
  bootstrapProjectId: Schema.optional(ProjectId),
  bootstrapThreadId: Schema.optional(ThreadId),
  /** Set for as long as this server runs, when the one before it ran out of memory. */
  outOfMemoryExit: Schema.optionalKey(ServerOutOfMemoryExit),
});
export type ServerLifecycleWelcomePayload = typeof ServerLifecycleWelcomePayload.Type;

export const ServerLifecycleStreamWelcomeEvent = Schema.Struct({
  version: Schema.Literal(1),
  sequence: NonNegativeInt,
  type: Schema.Literal("welcome"),
  payload: ServerLifecycleWelcomePayload,
});
export type ServerLifecycleStreamWelcomeEvent = typeof ServerLifecycleStreamWelcomeEvent.Type;

export const ServerLifecycleStreamReadyEvent = Schema.Struct({
  version: Schema.Literal(1),
  sequence: NonNegativeInt,
  type: Schema.Literal("ready"),
  payload: ServerLifecycleReadyPayload,
});
export type ServerLifecycleStreamReadyEvent = typeof ServerLifecycleStreamReadyEvent.Type;

export const ServerLifecycleStreamEvent = Schema.Union([
  ServerLifecycleStreamWelcomeEvent,
  ServerLifecycleStreamReadyEvent,
]);
export type ServerLifecycleStreamEvent = typeof ServerLifecycleStreamEvent.Type;

export const ServerProviderUpdatedPayload = Schema.Struct({
  providers: ServerProviders,
});
export type ServerProviderUpdatedPayload = typeof ServerProviderUpdatedPayload.Type;

export const ProviderUsageResetOutcome = Schema.Literals([
  "reset",
  "nothingToReset",
  "noCredit",
  "alreadyRedeemed",
]);
export type ProviderUsageResetOutcome = typeof ProviderUsageResetOutcome.Type;

export const ProviderUsageResetInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  idempotencyKey: TrimmedNonEmptyString,
  creditId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ProviderUsageResetInput = typeof ProviderUsageResetInput.Type;

export const ProviderUsageResetResult = Schema.Struct({
  outcome: ProviderUsageResetOutcome,
  providers: ServerProviders,
});
export type ProviderUsageResetResult = typeof ProviderUsageResetResult.Type;

export class ProviderUsageResetError extends Schema.TaggedErrorClass<ProviderUsageResetError>()(
  "ProviderUsageResetError",
  {
    instanceId: ProviderInstanceId,
    reason: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Provider usage reset failed for ${this.instanceId}: ${this.reason}`;
  }
}

export const ProviderPastAccountForgetInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  accountId: ServerProviderPastAccount.fields.id,
});
export type ProviderPastAccountForgetInput = typeof ProviderPastAccountForgetInput.Type;

/** One account's last reading, as a browser saved it before the host kept history. */
export const ProviderAccountHistoryImportEntry = Schema.Struct({
  driver: ProviderDriverKind,
  email: PastAccountEmail,
  windows: PastAccountWindows,
  reportedAt: IsoDateTime,
});
export type ProviderAccountHistoryImportEntry = typeof ProviderAccountHistoryImportEntry.Type;

export const ProviderAccountHistoryImportInput = Schema.Struct({
  accounts: Schema.Array(ProviderAccountHistoryImportEntry).check(
    Schema.isMaxLength(PROVIDER_ACCOUNT_HISTORY_IMPORT_LIMIT),
  ),
});
export type ProviderAccountHistoryImportInput = typeof ProviderAccountHistoryImportInput.Type;

export class ProviderAccountHistoryError extends Schema.TaggedErrorClass<ProviderAccountHistoryError>()(
  "ProviderAccountHistoryError",
  {
    reason: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export const ProviderAccountSwitchStatus = Schema.Literals([
  "logging_out",
  "starting_login",
  "waiting_for_authentication",
  "waiting_for_code",
  "refreshing_account",
  "succeeded",
  "cancelled",
  "failed",
]);
export type ProviderAccountSwitchStatus = typeof ProviderAccountSwitchStatus.Type;

export const ProviderAccountAuthenticationIntent = Schema.Literals(["sign-in", "reauthenticate"]);
export type ProviderAccountAuthenticationIntent = typeof ProviderAccountAuthenticationIntent.Type;

export const ProviderAccountSwitchState = Schema.Struct({
  id: TrimmedNonEmptyString,
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  status: ProviderAccountSwitchStatus,
  intent: Schema.optionalKey(ProviderAccountAuthenticationIntent),
  startedAt: IsoDateTime,
  updatedAt: IsoDateTime,
  authUrl: Schema.NullOr(Schema.String),
  verificationUrl: Schema.optional(Schema.String),
  previousAccountLabel: Schema.NullOr(Schema.String),
  currentAccountLabel: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
});
export type ProviderAccountSwitchState = typeof ProviderAccountSwitchState.Type;

export class ProviderAccountSwitchError extends Schema.TaggedErrorClass<ProviderAccountSwitchError>()(
  "ProviderAccountSwitchError",
  {
    instanceId: ProviderInstanceId,
    reason: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Provider account switch failed for ${this.instanceId}: ${this.reason}`;
  }
}

export const ServerProviderUpdateInput = Schema.Struct({
  provider: ProviderDriverKind,
  instanceId: Schema.optionalKey(ProviderInstanceId),
  /**
   * Defaults to `update`; `install` runs the from-scratch install command and
   * `uninstall` carries out the provider's `versionAdvisory.uninstall` plan.
   */
  action: Schema.optionalKey(ServerProviderMaintenanceAction),
});
export type ServerProviderUpdateInput = typeof ServerProviderUpdateInput.Type;

export class ServerProviderUpdateError extends Schema.TaggedErrorClass<ServerProviderUpdateError>()(
  "ServerProviderUpdateError",
  {
    provider: ProviderDriverKind,
    reason: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Provider update failed for ${this.provider}: ${this.reason}`;
  }
}

export const ServerSelfUpdateInput = Schema.Struct({
  /** Exact npm version of the `t3` package to install (never a dist-tag, so
      the server and the acknowledging client agree on what was requested). */
  targetVersion: TrimmedNonEmptyString,
});
export type ServerSelfUpdateInput = typeof ServerSelfUpdateInput.Type;

/** Acknowledgement that the update artifact is installed and the server is
    about to restart into it — the connection will drop moments later. */
export const ServerSelfUpdateResult = Schema.Struct({
  targetVersion: TrimmedNonEmptyString,
  method: ServerSelfUpdateMethod,
});
export type ServerSelfUpdateResult = typeof ServerSelfUpdateResult.Type;

export class ServerSelfUpdateError extends Schema.TaggedErrorClass<ServerSelfUpdateError>()(
  "ServerSelfUpdateError",
  {
    reason: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Server update failed: ${this.reason}`;
  }
}

const ProjectStoragePath = Schema.String.check(Schema.isMaxLength(1024));
const storageSession = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
export const ProjectStorageInput = Schema.Struct({
  projectId: ProjectId,
  request: Schema.Union([
    Schema.Struct({ action: Schema.Literal("scan"), path: ProjectStoragePath }),
    Schema.Struct({
      action: Schema.Literal("page"),
      session: storageSession,
      offset: NonNegativeInt,
      candidateOffset: Schema.optionalKey(NonNegativeInt),
    }),
    Schema.Struct({ action: Schema.Literal("cancel"), session: storageSession }),
    Schema.Struct({ action: Schema.Literal("inspect"), path: ProjectStoragePath }),
    Schema.Struct({
      action: Schema.Literal("review"),
      session: storageSession,
      days: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3650 })),
      keep: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
      paths: Schema.Array(ProjectStoragePath).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
    }),
    Schema.Struct({ action: Schema.Literal("delete"), confirmation: storageSession }),
  ]),
});
export type ProjectStorageInput = typeof ProjectStorageInput.Type;

const ProjectStorageEntry = Schema.Struct({
  allocated: Schema.Number,
  path: ProjectStoragePath,
  kind: Schema.Literals(["folder", "file", "skipped"]),
  bytes: Schema.Number,
  cache: Schema.Number,
  modified: Schema.Number,
  reason: Schema.optionalKey(Schema.String),
});
export type ProjectStorageEntry = typeof ProjectStorageEntry.Type;
export const ProjectStorageResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("listing"),
    session: storageSession,
    done: Schema.Boolean,
    count: NonNegativeInt,
    skipped: NonNegativeInt,
    limited: Schema.Boolean,
    total: Schema.Number,
    allocated: Schema.Number,
    cache: Schema.Number,
    entries: Schema.Array(ProjectStorageEntry),
    candidateCount: NonNegativeInt,
    candidateOffset: NonNegativeInt,
    candidatesLimited: Schema.Boolean,
    candidates: Schema.Array(ProjectStorageEntry).check(Schema.isMaxLength(40)),
    folders: NonNegativeInt,
  }),
  Schema.Struct({
    kind: Schema.Literal("file"),
    entry: ProjectStorageEntry,
    preview: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("blocked"),
    failures: Schema.Array(
      Schema.Struct({ path: ProjectStoragePath, reason: Schema.String }),
    ).check(Schema.isMaxLength(20)),
  }),
  Schema.Struct({
    kind: Schema.Literal("review"),
    confirmation: storageSession,
    targets: Schema.Array(ProjectStorageEntry),
    estimated: Schema.Number,
  }),
  Schema.Struct({
    kind: Schema.Literal("receipt"),
    removed: NonNegativeInt,
    failures: Schema.Array(ProjectStoragePath),
    reclaimed: Schema.NullOr(Schema.Number),
  }),
  Schema.Struct({ kind: Schema.Literal("cancelled") }),
]);
export type ProjectStorageResult = typeof ProjectStorageResult.Type;
export class ProjectStorageError extends Schema.TaggedErrorClass<ProjectStorageError>()(
  "ProjectStorageError",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}
