import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString, TrimmedString } from "../baseSchemas.ts";
import { DEFAULT_TEXT_GENERATION_MODEL, ProviderOptionSelections } from "../model.ts";
import { ModelSelection } from "../orchestration.ts";
import { ProviderApiKeyAccountAction, ProviderApiKeyAccounts } from "../providerApiKeyAccounts.ts";
import {
  ProviderDriverKind,
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "../providerInstance.ts";
import { SharedUsageBudgetConfig, SharedUsageBudgetConfigPatch } from "../sharedUsage.ts";
import { OrchestratorSettings, OrchestratorSettingsPatch } from "./orchestrator.ts";
import {
  AntigravitySettings,
  AntigravitySettingsPatch,
  ClaudeSettings,
  ClaudeSettingsPatch,
  CodexSettings,
  CodexSettingsPatch,
  CursorSettings,
  CursorSettingsPatch,
  DeepCodeSettings,
  DeepCodeSettingsPatch,
  GrokSettings,
  GrokSettingsPatch,
  KimiSettings,
  KimiSettingsPatch,
  MuseSettings,
  MuseSettingsPatch,
  OpenCodeSettings,
  OpenCodeSettingsPatch,
} from "./providers.ts";

// ── Server Settings (server-authoritative) ────────────────────

export const MIN_AUTO_COMPACTION_THRESHOLD_PERCENTAGE = 50;
export const MAX_AUTO_COMPACTION_THRESHOLD_PERCENTAGE = 95;
export const DEFAULT_AUTO_COMPACTION_THRESHOLD_PERCENTAGE = 80;
export const AutoCompactionThresholdPercentage = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_AUTO_COMPACTION_THRESHOLD_PERCENTAGE,
    maximum: MAX_AUTO_COMPACTION_THRESHOLD_PERCENTAGE,
  }),
);
export type AutoCompactionThresholdPercentage = typeof AutoCompactionThresholdPercentage.Type;

/**
 * What a Claude thread does about a large history whose prompt cache lapsed:
 * compact it when the next message arrives, compact it shortly before the
 * cache lapses, or leave it. See `@t3tools/shared/idleCompaction`.
 */
export const ClaudeIdleCompactionMode = Schema.Literals(["onReturn", "beforeCacheExpires", "off"]);
export type ClaudeIdleCompactionMode = typeof ClaudeIdleCompactionMode.Type;
export const DEFAULT_CLAUDE_IDLE_COMPACTION_MODE: ClaudeIdleCompactionMode = "onReturn";

export const ThreadEnvMode = Schema.Literals(["local", "worktree"]);
export type ThreadEnvMode = typeof ThreadEnvMode.Type;

/** Controls admission to the provider instance. Each thread owns its session in both modes. */
export const ChatMode = Schema.Literals(["standard", "shared-backend"]);
export type ChatMode = typeof ChatMode.Type;
export const DEFAULT_CHAT_MODE: ChatMode = "standard";

/** Legacy limits remain readable for older clients. Shared conversations ignore them. */
export const MIN_SHARED_BACKEND_CONCURRENCY = 1;
export const MAX_SHARED_BACKEND_CONCURRENCY = 32;
export const DEFAULT_SHARED_BACKEND_CONCURRENCY = 4;
export const SharedBackendConcurrency = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_SHARED_BACKEND_CONCURRENCY,
    maximum: MAX_SHARED_BACKEND_CONCURRENCY,
  }),
);
export type SharedBackendConcurrency = typeof SharedBackendConcurrency.Type;

/**
 * Maximum permitted total active agents in shared mode (including the shared
 * agent itself). `0` disables subagents and preserves the default shared-mode ban.
 */
export const MIN_SHARED_BACKEND_MAX_SUBAGENTS = 0;
export const MAX_SHARED_BACKEND_MAX_SUBAGENTS = 32;
export const DEFAULT_SHARED_BACKEND_MAX_SUBAGENTS = 0;
export const SharedBackendMaxSubagents = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_SHARED_BACKEND_MAX_SUBAGENTS,
    maximum: MAX_SHARED_BACKEND_MAX_SUBAGENTS,
  }),
);
export type SharedBackendMaxSubagents = typeof SharedBackendMaxSubagents.Type;

export const SharedBackendInstanceConfig = Schema.Struct({
  maxActiveThreads: Schema.optionalKey(Schema.NullOr(SharedBackendConcurrency)),
});
export type SharedBackendInstanceConfig = typeof SharedBackendInstanceConfig.Type;

export const SharedBackendSettings = Schema.Struct({
  /** Each provider can use one account and model, including its effort options. */
  providerSelections: Schema.optionalKey(Schema.Record(ProviderDriverKind, ModelSelection)),
  maxActiveThreads: SharedBackendConcurrency.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SHARED_BACKEND_CONCURRENCY)),
  ),
  maxSubagents: SharedBackendMaxSubagents.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SHARED_BACKEND_MAX_SUBAGENTS)),
  ),
  instances: Schema.Record(ProviderInstanceId, SharedBackendInstanceConfig).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  /** Optional owner-set advisory budget for sustained shared-mode usage alerts (off by default). */
  usageBudget: Schema.optionalKey(SharedUsageBudgetConfig),
}).pipe(Schema.withDecodingDefault(Effect.succeed({})));
export type SharedBackendSettings = typeof SharedBackendSettings.Type;

export const SharedBackendSettingsPatch = Schema.Struct({
  /** Replace a provider's whole selection. Null restores individual chat choices. */
  providerSelections: Schema.optionalKey(
    Schema.Record(ProviderDriverKind, Schema.NullOr(ModelSelection)),
  ),
  maxActiveThreads: Schema.optionalKey(SharedBackendConcurrency),
  maxSubagents: Schema.optionalKey(SharedBackendMaxSubagents),
  /**
   * Merges entries into `sharedBackend.instances`. Passing `null` removes that
   * instance's override.
   */
  instances: Schema.optionalKey(
    Schema.Record(ProviderInstanceId, Schema.NullOr(SharedBackendInstanceConfig)),
  ),
  /** Merges optional advisory budget fields into `sharedBackend.usageBudget`. */
  usageBudget: Schema.optionalKey(SharedUsageBudgetConfigPatch),
});
export type SharedBackendSettingsPatch = typeof SharedBackendSettingsPatch.Type;

/**
 * How many automatic turns (scheduled tasks, chats continuing on their own)
 * run at once on this environment. More wait their turn; messages a person
 * sends are never held.
 */
export const MIN_BACKGROUND_TURN_LIMIT = 1;
export const MAX_BACKGROUND_TURNS_PER_PROVIDER = 32;
export const MAX_BACKGROUND_TURNS_GLOBAL = 64;
export const DEFAULT_BACKGROUND_TURNS_PER_PROVIDER = 6;
export const DEFAULT_BACKGROUND_TURNS_GLOBAL = 12;
const BackgroundTurnsPerProvider = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_BACKGROUND_TURN_LIMIT,
    maximum: MAX_BACKGROUND_TURNS_PER_PROVIDER,
  }),
);
const BackgroundTurnsGlobal = Schema.Int.check(
  Schema.isBetween({ minimum: MIN_BACKGROUND_TURN_LIMIT, maximum: MAX_BACKGROUND_TURNS_GLOBAL }),
);

/**
 * `global` must be at least `perProvider`. The server checks that when the
 * limits are saved, not here: a settings file that fails to decode loses every
 * setting in it.
 */
export const BackgroundTurnLimits = Schema.Struct({
  perProvider: BackgroundTurnsPerProvider.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BACKGROUND_TURNS_PER_PROVIDER)),
  ),
  global: BackgroundTurnsGlobal.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BACKGROUND_TURNS_GLOBAL)),
  ),
}).pipe(Schema.withDecodingDefault(Effect.succeed({})));
export type BackgroundTurnLimits = typeof BackgroundTurnLimits.Type;

export const MIN_ATTACHMENT_RETENTION_HOURS = 1;
export const MAX_ATTACHMENT_RETENTION_HOURS = 8_760;
export const DEFAULT_ATTACHMENT_RETENTION_HOURS = 48;
export const AttachmentRetentionHours = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_ATTACHMENT_RETENTION_HOURS,
    maximum: MAX_ATTACHMENT_RETENTION_HOURS,
  }),
);
export type AttachmentRetentionHours = typeof AttachmentRetentionHours.Type;

export const MIN_BACKUP_WORKTREES_BELOW_GB = 1;
/** 16 TB, the most a board can ask to keep free as well. */
export const MAX_BACKUP_WORKTREES_BELOW_GB = 16_384;
/** What an unset `backupWorktreesBelowGb` amounts to, unless a board keeps more space free. */
export const DEFAULT_BACKUP_WORKTREES_BELOW_GB = 25;
export const BackupWorktreesBelowGb = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_BACKUP_WORKTREES_BELOW_GB,
    maximum: MAX_BACKUP_WORKTREES_BELOW_GB,
  }),
);
export type BackupWorktreesBelowGb = typeof BackupWorktreesBelowGb.Type;

export const MAX_GLOBAL_STANDING_RULES_BYTES = 16 * 1024;
const globalStandingRulesEncoder = new TextEncoder();

export const GlobalStandingRules = TrimmedString.check(
  Schema.makeFilter(
    (value) =>
      globalStandingRulesEncoder.encode(value).byteLength <= MAX_GLOBAL_STANDING_RULES_BYTES,
    {
      title: "MaxGlobalStandingRulesBytes",
      description: `Global standing rules must be at most 16 KiB (${MAX_GLOBAL_STANDING_RULES_BYTES} UTF-8 bytes).`,
      message: `Global standing rules must be at most 16 KiB (${MAX_GLOBAL_STANDING_RULES_BYTES} UTF-8 bytes).`,
    },
  ),
);
export type GlobalStandingRules = typeof GlobalStandingRules.Type;

export const ObservabilitySettings = Schema.Struct({
  otlpTracesUrl: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  otlpMetricsUrl: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
});
export type ObservabilitySettings = typeof ObservabilitySettings.Type;

export const SourceControlWritingStyleMode = Schema.Literals([
  "repo_conventions",
  "conventional_commits",
  "custom",
]);
export type SourceControlWritingStyleMode = typeof SourceControlWritingStyleMode.Type;

export const SourceControlWritingStyleSettings = Schema.Struct({
  mode: SourceControlWritingStyleMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("repo_conventions" as const)),
  ),
  customInstructions: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  followChangeRequestTemplates: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
});
export type SourceControlWritingStyleSettings = typeof SourceControlWritingStyleSettings.Type;

export const DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL = Duration.seconds(30);
export const DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL = Duration.minutes(5);

export const BackgroundActivityProfile = Schema.Literals([
  "balanced",
  "performance",
  "battery-saver",
]);
export type BackgroundActivityProfile = typeof BackgroundActivityProfile.Type;
export const DEFAULT_BACKGROUND_ACTIVITY_PROFILE: BackgroundActivityProfile = "balanced";

export const BackgroundActivityProfileSelection = Schema.Literals([
  "balanced",
  "performance",
  "battery-saver",
  "custom",
]);
export type BackgroundActivityProfileSelection = typeof BackgroundActivityProfileSelection.Type;

export const BackgroundActivityOverrides = Schema.Struct({
  automaticGitFetchInterval: Schema.optionalKey(Schema.DurationFromMillis),
  providerHealthRefreshInterval: Schema.optionalKey(Schema.DurationFromMillis),
  hostPowerMonitorActiveInterval: Schema.optionalKey(Schema.DurationFromMillis),
  hostPowerMonitorIdleInterval: Schema.optionalKey(Schema.DurationFromMillis),
  idleClientTtl: Schema.optionalKey(Schema.DurationFromMillis),
  pauseWhenHostLocked: Schema.optionalKey(Schema.Boolean),
  pauseWhenHostLowPower: Schema.optionalKey(Schema.Boolean),
  pauseWhenClientLowPower: Schema.optionalKey(Schema.Boolean),
  pauseWhenOnBattery: Schema.optionalKey(Schema.Boolean),
});
export type BackgroundActivityOverrides = typeof BackgroundActivityOverrides.Type;

export const BackgroundActivitySettings = Schema.Struct({
  schemaVersion: Schema.Literal(1).pipe(Schema.withDecodingDefault(Effect.succeed(1 as const))),
  profile: BackgroundActivityProfileSelection.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BACKGROUND_ACTIVITY_PROFILE)),
  ),
  baseProfile: Schema.optionalKey(BackgroundActivityProfile),
  overrides: BackgroundActivityOverrides.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
}).pipe(Schema.withDecodingDefault(Effect.succeed({})));
export type BackgroundActivitySettings = typeof BackgroundActivitySettings.Type;

/** Exact provider-instance/model pairs; an empty allowlist intentionally allows nothing. */
export const ModelAccessPolicy = Schema.Struct({
  mode: Schema.Literals(["all", "block", "allow"]),
  models: Schema.Array(
    Schema.Struct({ instanceId: ProviderInstanceId, model: TrimmedNonEmptyString }),
  ),
});
export type ModelAccessPolicy = typeof ModelAccessPolicy.Type;
export const DEFAULT_MODEL_ACCESS_POLICY: ModelAccessPolicy = { mode: "all", models: [] };

/**
 * Bump to show first-run provider setup again on environments that finished
 * an older version. Zero means setup has never been completed or skipped.
 */
export const PROVIDER_SETUP_VERSION = 1;

/**
 * Bump to show the first-run preferences and welcome tour again. It only ever
 * opens by itself on an environment with no projects, so people already working
 * are not interrupted; anyone can replay it from Settings or the command palette.
 */
export const WELCOME_TOUR_VERSION = 1;

export const ServerSettings = Schema.Struct({
  /** Unset until an explicit choice or migration from the original client preference. */
  askFewerQuestionsEnabled: Schema.optionalKey(Schema.Boolean),
  /** First-run provider setup this environment finished or skipped. */
  providerSetupVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(
    Schema.withDecodingDefault(Effect.succeed(0)),
  ),
  /** First-run preferences and tour this environment finished or skipped. */
  welcomeTourVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(
    Schema.withDecodingDefault(Effect.succeed(0)),
  ),
  /** A root agent chat policy is inherited by all of its side chats. */
  threadModelPolicies: Schema.Record(TrimmedNonEmptyString, ModelAccessPolicy).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  archivedThreadAutoDelete: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * Devices connected to this environment also reach the environments its
   * desktop app added, through this environment's relay.
   */
  shareConnectedComputers: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * Allow connected Solla devices to answer privileged elevation and
   * verification prompts on this computer (Windows UAC via the opt-in
   * elevation service, macOS sudo askpass and Xcode/codesign login keychain
   * unlocks) through an interactive in-app card. Off by default.
   */
  remoteElevationApproval: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * When enabled, Solla-held browser passkeys pause and show an in-app
   * approval card on connected devices before signing or registering instead
   * of asserting automatically. Off by default.
   */
  passkeyApprovalRequired: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  keepVibeWorktrees: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * Optional secondary directory (for example on an external APFS, ext4, or NTFS drive)
   * used for new Vibe worktrees when primary worktree volume headroom is low.
   * Leave empty to use only the default worktrees directory.
   */
  backupWorktreesDir: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** Off keeps `backupWorktreesDir`, but no new worktree goes there. */
  backupWorktreesEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * New worktrees use the backup folder while the default drive has less than
   * this many GB free. `null` is the built-in rule: 25 GB, or 2.5 times the space
   * a board keeps free when that is more. A number set here is used exactly.
   */
  backupWorktreesBelowGb: Schema.NullOr(BackupWorktreesBelowGb).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  automaticStorageCleanupEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
  attachmentRetentionHours: AttachmentRetentionHours.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_ATTACHMENT_RETENTION_HOURS)),
  ),
  autoCompactionThresholdPercentage: AutoCompactionThresholdPercentage.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AUTO_COMPACTION_THRESHOLD_PERCENTAGE)),
  ),
  claudeTokenOptimizerEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  claudeIdleCompaction: ClaudeIdleCompactionMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_CLAUDE_IDLE_COMPACTION_MODE)),
  ),
  // Threads the person chose to keep at full history. Replaced as a whole.
  claudeIdleCompactionKeptThreadIds: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  // Solla's own Claude skills (verify before done, fresh-eyes review, plan first).
  sollaSkills: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * User-authored standing rules delivered once per provider session across all
   * coding providers. Leave empty to let Claude and Codex use their native
   * global rule files while Solla shares a read-only fallback with providers
   * that do not have one on this host.
   */
  globalStandingRules: GlobalStandingRules.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  enableAssistantStreaming: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  enableProviderUpdateChecks: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  backgroundActivity: BackgroundActivitySettings,
  // Legacy flat fields retained for old settings files and old clients. New
  // consumers should resolve `backgroundActivity` instead.
  automaticGitFetchInterval: Schema.DurationFromMillis.pipe(
    Schema.withDecodingDefault(
      Effect.succeed(Duration.toMillis(DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL)),
    ),
  ),
  providerHealthRefreshInterval: Schema.DurationFromMillis.pipe(
    Schema.withDecodingDefault(
      Effect.succeed(Duration.toMillis(DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL)),
    ),
  ),
  backgroundActivityProfile: BackgroundActivityProfile.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BACKGROUND_ACTIVITY_PROFILE)),
  ),
  defaultThreadEnvMode: ThreadEnvMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("local" as const satisfies ThreadEnvMode)),
  ),
  backgroundTurnLimits: BackgroundTurnLimits,
  chatMode: ChatMode.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_CHAT_MODE))),
  sharedBackend: SharedBackendSettings,
  newWorktreesStartFromOrigin: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
  /**
   * In a chat in Agent mode, Solla answers the agent's questions with the
   * recommended option and approves its actions for the person. Off: they
   * wait for the person, as in other modes.
   */
  agentModeAnswers: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * In a chat in Agent mode, automatically approve `present_ship_it` deploy
   * actions so the agent proceeds immediately instead of pausing for
   * confirmation. Off: Agent mode shows the Ship it button and waits.
   */
  agentModeAutoShip: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * Chats Solla starts on its own (side chats, delegated workers, the work
   * chats of a call) begin in Agent mode. Off: Default mode, unless the
   * request names a mode.
   */
  startChatsInAgentMode: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  addProjectBaseDirectory: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  textGenerationModelSelection: ModelSelection.pipe(
    Schema.withDecodingDefault(
      Effect.succeed({
        instanceId: ProviderInstanceId.make("codex"),
        model: DEFAULT_TEXT_GENERATION_MODEL,
      }),
    ),
  ),
  sourceControlWritingStyle: SourceControlWritingStyleSettings.pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  sourceControlWriterModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),

  // Legacy single-instance-per-driver settings. Continues to be the source
  // of truth until `providerInstances` (below) lands per-driver migration
  // shims and the server starts hydrating instances from it. Driver-specific
  // schemas live here for the duration of the migration; once each driver
  // owns its config in its own package, this struct shrinks to nothing and
  // is removed entirely.
  providers: Schema.Struct({
    codex: CodexSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    claudeAgent: ClaudeSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    cursor: CursorSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    grok: GrokSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    opencode: OpenCodeSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    antigravity: AntigravitySettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    deepcode: DeepCodeSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    muse: MuseSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    kimi: KimiSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  }).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  // New driver-agnostic instance map. Keyed by `ProviderInstanceId`; values
  // are `ProviderInstanceConfig` envelopes. The driver-specific config blob
  // is `Schema.Unknown` at this layer so envelopes with unknown drivers
  // (forks, downgrades, in-flight PR branches) round-trip without loss.
  // See providerInstance.ts for the forward/backward compatibility invariant.
  providerInstances: Schema.Record(ProviderInstanceId, ProviderInstanceConfig).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  providerApiKeyAccounts: Schema.optionalKey(
    Schema.Record(ProviderInstanceId, ProviderApiKeyAccounts),
  ),
  observability: ObservabilitySettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  orchestrator: OrchestratorSettings,
});
export type ServerSettings = typeof ServerSettings.Type;

export const DEFAULT_SERVER_SETTINGS: ServerSettings = Schema.decodeSync(ServerSettings)({});

export const ServerSettingsOperation = Schema.Literals([
  "normalize",
  "check-exists",
  "read-file",
  "read-secret",
  "remove-secret",
  "remove-stale-secret",
  "write-secret",
  "write-file",
  "prepare-directory",
]);
export type ServerSettingsOperation = typeof ServerSettingsOperation.Type;

export class ServerSettingsError extends Schema.TaggedErrorClass<ServerSettingsError>()(
  "ServerSettingsError",
  {
    settingsPath: Schema.String,
    operation: ServerSettingsOperation,
    providerInstanceId: Schema.optional(Schema.String),
    environmentVariable: Schema.optional(Schema.String),
    detail: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const provider =
      this.providerInstanceId === undefined ? "" : ` for provider ${this.providerInstanceId}`;
    const variable =
      this.environmentVariable === undefined
        ? ""
        : ` and environment variable ${this.environmentVariable}`;
    return (
      this.detail ??
      `Server settings ${this.operation} failed${provider}${variable} at ${this.settingsPath}.`
    );
  }
}

// ── Server Settings Patch (replace with a Schema.deepPartial if available) ──────────────────────────────────────────

const ModelSelectionPatch = Schema.Struct({
  instanceId: Schema.optionalKey(ProviderInstanceId),
  model: Schema.optionalKey(TrimmedNonEmptyString),
  options: Schema.optionalKey(ProviderOptionSelections),
});

export const ServerSettingsPatch = Schema.Struct({
  askFewerQuestionsEnabled: Schema.optionalKey(Schema.Boolean),
  /** A late client migration must never overwrite a choice made on another device. */
  initializeAskFewerQuestions: Schema.optionalKey(Schema.Literal(true)),
  providerSetupVersion: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  welcomeTourVersion: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  // Merge individual thread entries, replacing each entire policy atomically.
  threadModelPolicies: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, ModelAccessPolicy)),
  // Server settings
  archivedThreadAutoDelete: Schema.optionalKey(Schema.Boolean),
  shareConnectedComputers: Schema.optionalKey(Schema.Boolean),
  remoteElevationApproval: Schema.optionalKey(Schema.Boolean),
  passkeyApprovalRequired: Schema.optionalKey(Schema.Boolean),
  keepVibeWorktrees: Schema.optionalKey(Schema.Boolean),
  backupWorktreesDir: Schema.optionalKey(TrimmedString),
  backupWorktreesEnabled: Schema.optionalKey(Schema.Boolean),
  backupWorktreesBelowGb: Schema.optionalKey(Schema.NullOr(BackupWorktreesBelowGb)),
  automaticStorageCleanupEnabled: Schema.optionalKey(Schema.Boolean),
  attachmentRetentionHours: Schema.optionalKey(AttachmentRetentionHours),
  autoCompactionThresholdPercentage: Schema.optionalKey(AutoCompactionThresholdPercentage),
  claudeTokenOptimizerEnabled: Schema.optionalKey(Schema.Boolean),
  claudeIdleCompaction: Schema.optionalKey(ClaudeIdleCompactionMode),
  claudeIdleCompactionKeptThreadIds: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  sollaSkills: Schema.optionalKey(Schema.Boolean),
  globalStandingRules: Schema.optionalKey(GlobalStandingRules),
  enableAssistantStreaming: Schema.optionalKey(Schema.Boolean),
  enableProviderUpdateChecks: Schema.optionalKey(Schema.Boolean),
  backgroundActivity: Schema.optionalKey(
    Schema.Struct({
      schemaVersion: Schema.optionalKey(Schema.Literal(1)),
      profile: Schema.optionalKey(BackgroundActivityProfileSelection),
      baseProfile: Schema.optionalKey(BackgroundActivityProfile),
      overrides: Schema.optionalKey(BackgroundActivityOverrides),
    }),
  ),
  automaticGitFetchInterval: Schema.optionalKey(Schema.DurationFromMillis),
  providerHealthRefreshInterval: Schema.optionalKey(Schema.DurationFromMillis),
  backgroundActivityProfile: Schema.optionalKey(BackgroundActivityProfile),
  defaultThreadEnvMode: Schema.optionalKey(ThreadEnvMode),
  backgroundTurnLimits: Schema.optionalKey(
    Schema.Struct({
      perProvider: Schema.optionalKey(BackgroundTurnsPerProvider),
      global: Schema.optionalKey(BackgroundTurnsGlobal),
    }),
  ),
  chatMode: Schema.optionalKey(ChatMode),
  sharedBackend: Schema.optionalKey(SharedBackendSettingsPatch),
  newWorktreesStartFromOrigin: Schema.optionalKey(Schema.Boolean),
  agentModeAnswers: Schema.optionalKey(Schema.Boolean),
  agentModeAutoShip: Schema.optionalKey(Schema.Boolean),
  startChatsInAgentMode: Schema.optionalKey(Schema.Boolean),
  addProjectBaseDirectory: Schema.optionalKey(TrimmedString),
  textGenerationModelSelection: Schema.optionalKey(ModelSelectionPatch),
  sourceControlWritingStyle: Schema.optionalKey(
    Schema.Struct({
      mode: Schema.optionalKey(SourceControlWritingStyleMode),
      customInstructions: Schema.optionalKey(TrimmedString),
      followChangeRequestTemplates: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  sourceControlWriterModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  observability: Schema.optionalKey(
    Schema.Struct({
      otlpTracesUrl: Schema.optionalKey(TrimmedString),
      otlpMetricsUrl: Schema.optionalKey(TrimmedString),
    }),
  ),
  providers: Schema.optionalKey(
    Schema.Struct({
      codex: Schema.optionalKey(CodexSettingsPatch),
      claudeAgent: Schema.optionalKey(ClaudeSettingsPatch),
      cursor: Schema.optionalKey(CursorSettingsPatch),
      grok: Schema.optionalKey(GrokSettingsPatch),
      opencode: Schema.optionalKey(OpenCodeSettingsPatch),
      antigravity: Schema.optionalKey(AntigravitySettingsPatch),
      deepcode: Schema.optionalKey(DeepCodeSettingsPatch),
      muse: Schema.optionalKey(MuseSettingsPatch),
      kimi: Schema.optionalKey(KimiSettingsPatch),
    }),
  ),
  // Retained on the wire so older clients receive an actionable rejection.
  providerInstances: Schema.optionalKey(Schema.Record(ProviderInstanceId, ProviderInstanceConfig)),
  // Each entry replaces one complete configuration. Null removes that instance.
  providerInstanceChanges: Schema.optionalKey(
    Schema.Record(ProviderInstanceId, Schema.NullOr(ProviderInstanceConfig)),
  ),
  providerApiKeyAccountAction: Schema.optionalKey(ProviderApiKeyAccountAction),
  orchestrator: Schema.optionalKey(OrchestratorSettingsPatch),
});
export type ServerSettingsPatch = typeof ServerSettingsPatch.Type;
