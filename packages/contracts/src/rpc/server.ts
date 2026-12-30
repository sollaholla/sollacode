import * as Schema from "effect/Schema";
import * as Rpc from "effect/unstable/rpc/Rpc";

import { AppUpdateCommandInput, AppUpdateStatus } from "../appUpdate.ts";
import {
  AuthAccessStreamError,
  AuthAccessStreamEvent,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import {
  BackgroundPolicySnapshot,
  ClientActivityReportInput,
  HostPowerSnapshot,
} from "../background.ts";
import { TrimmedNonEmptyString } from "../baseSchemas.ts";
import { FollowUpSuggestionInput, FollowUpSuggestionResult } from "../composer.ts";
import { TextGenerationError } from "../git.ts";
import { HostVitals } from "../hostVitals.ts";
import { KeybindingsConfigError } from "../keybindings.ts";
import { ProviderInstanceId } from "../providerInstance.ts";
import { RelayedEnvironmentList, RelayedEnvironmentsPublishInput } from "../relayedEnvironments.ts";
import {
  ResourceTelemetryHistory,
  ResourceTelemetryHistoryInput,
  ResourceTelemetryRetryResult,
  ResourceTelemetrySnapshot,
} from "../resourceTelemetry.ts";
import { SharedUsageResetInput, SharedUsageSnapshot } from "../sharedUsage.ts";
import {
  ChatHistoryCleanupError,
  ChatHistoryCleanupInput,
  ChatHistoryCleanupPreview,
  ChatHistoryCleanupPreviewInput,
  ChatHistoryCleanupResult,
  CodexResetFeedStatus,
  ProjectStorageError,
  ProjectStorageInput,
  ProjectStorageResult,
  DatabaseStorageError,
  DatabaseStorageStatus,
  BackupWorktreesStatus,
  GlobalStandingRulesError,
  GlobalStandingRulesImportInput,
  GlobalStandingRulesImportResult,
  GlobalStandingRulesStatus,
  DatabaseReclaimResult,
  HostRepairStartError,
  HostRepairStartInput,
  HostRepairStartResult,
  ProviderAccountSwitchError,
  ProviderAccountSwitchState,
  ProviderAccountAuthenticationIntent,
  ProviderAccountHistoryError,
  ProviderAccountHistoryImportInput,
  ProviderPastAccountForgetInput,
  ProviderUsageResetError,
  ProviderUsageResetInput,
  ProviderUsageResetResult,
  ServerConfig,
  ServerConfigStreamEvent,
  ServerLifecycleStreamEvent,
  ServerProcessDiagnosticsResult,
  ServerProcessResourceHistoryInput,
  ServerProcessResourceHistoryResult,
  ServerProviderUpdateError,
  ServerProviderUpdateInput,
  ServerProviderUpdatedPayload,
  ServerRemoveKeybindingInput,
  ServerRemoveKeybindingResult,
  ServerSelfUpdateError,
  ServerSelfUpdateInput,
  ServerSelfUpdateResult,
  ServerSignalProcessInput,
  ServerSignalProcessResult,
  ServerTraceDiagnosticsResult,
  ServerUpsertKeybindingInput,
  ServerUpsertKeybindingResult,
  StorageCleanupAskChatsInput,
  StorageCleanupAskChatsResult,
  StorageCleanupStartError,
  StorageCleanupStartInput,
  StorageCleanupStartResult,
} from "../server.ts";
import { ServerSettings, ServerSettingsError, ServerSettingsPatch } from "../settings.ts";
import { SourceControlDiscoveryResult } from "../sourceControl.ts";
import { VoiceTranscriptCorrectionInput, VoiceTranscriptCorrectionResult } from "../voice.ts";
import {
  WebPushEndpointInput,
  WebPushError,
  WebPushStatus,
  WebPushStatusInput,
  WebPushSubscribeInput,
} from "../webPush.ts";
import { WS_METHODS } from "./methods.ts";

export const WsServerUpsertKeybindingRpc = Rpc.make(WS_METHODS.serverUpsertKeybinding, {
  payload: ServerUpsertKeybindingInput,
  success: ServerUpsertKeybindingResult,
  error: Schema.Union([KeybindingsConfigError, EnvironmentAuthorizationError]),
});

export const WsServerRemoveKeybindingRpc = Rpc.make(WS_METHODS.serverRemoveKeybinding, {
  payload: ServerRemoveKeybindingInput,
  success: ServerRemoveKeybindingResult,
  error: Schema.Union([KeybindingsConfigError, EnvironmentAuthorizationError]),
});

export const WsServerProbeRpc = Rpc.make(WS_METHODS.serverProbe, {
  payload: Schema.Struct({}),
  success: Schema.Struct({}),
  error: EnvironmentAuthorizationError,
});

export const WsServerGetConfigRpc = Rpc.make(WS_METHODS.serverGetConfig, {
  payload: Schema.Struct({}),
  success: ServerConfig,
  error: Schema.Union([KeybindingsConfigError, ServerSettingsError, EnvironmentAuthorizationError]),
});

export const WsServerRefreshProvidersRpc = Rpc.make(WS_METHODS.serverRefreshProviders, {
  payload: Schema.Struct({
    /**
     * When supplied, only refresh this specific provider instance. When
     * omitted, refresh all configured instances — the legacy `refresh()`
     * behaviour retained for transports that still dispatch untargeted
     * refreshes.
     */
    instanceId: Schema.optional(ProviderInstanceId),
  }),
  success: ServerProviderUpdatedPayload,
  error: EnvironmentAuthorizationError,
});

export const WsServerCheckCodexResetFeedRpc = Rpc.make(WS_METHODS.serverCheckCodexResetFeed, {
  payload: Schema.Struct({}),
  success: CodexResetFeedStatus,
  error: EnvironmentAuthorizationError,
});

export const WsServerConsumeProviderUsageResetRpc = Rpc.make(
  WS_METHODS.serverConsumeProviderUsageReset,
  {
    payload: ProviderUsageResetInput,
    success: ProviderUsageResetResult,
    error: Schema.Union([ProviderUsageResetError, EnvironmentAuthorizationError]),
  },
);

/** Drops one past account from an instance's list. Signs nobody out. */
export const WsServerForgetProviderPastAccountRpc = Rpc.make(
  WS_METHODS.serverForgetProviderPastAccount,
  {
    payload: ProviderPastAccountForgetInput,
    success: Schema.Struct({}),
    error: Schema.Union([ProviderAccountHistoryError, EnvironmentAuthorizationError]),
  },
);

/** Hands over the past accounts a browser saved before the host kept them. */
export const WsServerImportProviderAccountHistoryRpc = Rpc.make(
  WS_METHODS.serverImportProviderAccountHistory,
  {
    payload: ProviderAccountHistoryImportInput,
    success: Schema.Struct({}),
    error: Schema.Union([ProviderAccountHistoryError, EnvironmentAuthorizationError]),
  },
);

export const WsServerStartProviderAccountSwitchRpc = Rpc.make(
  WS_METHODS.serverStartProviderAccountSwitch,
  {
    payload: Schema.Struct({
      instanceId: ProviderInstanceId,
      intent: ProviderAccountAuthenticationIntent,
    }),
    success: ProviderAccountSwitchState,
    error: Schema.Union([ProviderAccountSwitchError, EnvironmentAuthorizationError]),
  },
);

export const WsServerLegacyStartProviderAccountSwitchRpc = Rpc.make(
  WS_METHODS.serverLegacyStartProviderAccountSwitch,
  {
    payload: Schema.Struct({ instanceId: ProviderInstanceId }),
    success: ProviderAccountSwitchState,
    error: Schema.Union([ProviderAccountSwitchError, EnvironmentAuthorizationError]),
  },
);

export const WsServerCreateClaudeAccountRpc = Rpc.make(WS_METHODS.serverCreateClaudeAccount, {
  payload: Schema.Struct({}),
  success: Schema.Struct({ instanceId: ProviderInstanceId }),
  error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
});

export const WsServerGetProviderAccountSwitchRpc = Rpc.make(
  WS_METHODS.serverGetProviderAccountSwitch,
  {
    payload: Schema.Struct({
      instanceId: ProviderInstanceId,
      switchId: Schema.optionalKey(Schema.String),
    }),
    success: Schema.NullOr(ProviderAccountSwitchState),
    error: EnvironmentAuthorizationError,
  },
);

export const WsServerOpenProviderAccountSwitchAuthLinkRpc = Rpc.make(
  WS_METHODS.serverOpenProviderAccountSwitchAuthLink,
  {
    payload: Schema.Struct({
      instanceId: ProviderInstanceId,
      switchId: Schema.String,
    }),
    success: ProviderAccountSwitchState,
    error: Schema.Union([ProviderAccountSwitchError, EnvironmentAuthorizationError]),
  },
);

export const WsServerSubmitProviderAccountSwitchCodeRpc = Rpc.make(
  WS_METHODS.serverSubmitProviderAccountSwitchCode,
  {
    payload: Schema.Struct({
      instanceId: ProviderInstanceId,
      switchId: Schema.String,
      code: TrimmedNonEmptyString.check(Schema.isMaxLength(16_384)),
    }),
    success: ProviderAccountSwitchState,
    error: Schema.Union([ProviderAccountSwitchError, EnvironmentAuthorizationError]),
  },
);

export const WsServerCancelProviderAccountSwitchRpc = Rpc.make(
  WS_METHODS.serverCancelProviderAccountSwitch,
  {
    payload: Schema.Struct({
      instanceId: ProviderInstanceId,
      switchId: Schema.String,
    }),
    success: ProviderAccountSwitchState,
    error: Schema.Union([ProviderAccountSwitchError, EnvironmentAuthorizationError]),
  },
);

export const WsServerUpdateProviderRpc = Rpc.make(WS_METHODS.serverUpdateProvider, {
  payload: ServerProviderUpdateInput,
  success: ServerProviderUpdatedPayload,
  error: Schema.Union([ServerProviderUpdateError, EnvironmentAuthorizationError]),
});

export const WsServerUpdateServerRpc = Rpc.make(WS_METHODS.serverUpdateServer, {
  payload: ServerSelfUpdateInput,
  success: ServerSelfUpdateResult,
  error: Schema.Union([ServerSelfUpdateError, EnvironmentAuthorizationError]),
});

export const WsServerGetSettingsRpc = Rpc.make(WS_METHODS.serverGetSettings, {
  payload: Schema.Struct({}),
  success: ServerSettings,
  error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
});

export const WsServerUpdateSettingsRpc = Rpc.make(WS_METHODS.serverUpdateSettings, {
  payload: Schema.Struct({ patch: ServerSettingsPatch }),
  success: ServerSettings,
  error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
});

export const WsVoiceTranscriptCorrectRpc = Rpc.make(WS_METHODS.voiceTranscriptCorrect, {
  payload: VoiceTranscriptCorrectionInput,
  success: VoiceTranscriptCorrectionResult,
  error: Schema.Union([TextGenerationError, EnvironmentAuthorizationError]),
});

export const WsComposerFollowUpSuggestionRpc = Rpc.make(WS_METHODS.composerFollowUpSuggestion, {
  payload: FollowUpSuggestionInput,
  success: FollowUpSuggestionResult,
  error: Schema.Union([TextGenerationError, EnvironmentAuthorizationError]),
});

export const WsServerDiscoverSourceControlRpc = Rpc.make(WS_METHODS.serverDiscoverSourceControl, {
  payload: Schema.Struct({}),
  success: SourceControlDiscoveryResult,
  error: EnvironmentAuthorizationError,
});

export const WsServerGetTraceDiagnosticsRpc = Rpc.make(WS_METHODS.serverGetTraceDiagnostics, {
  payload: Schema.Struct({}),
  success: ServerTraceDiagnosticsResult,
  error: EnvironmentAuthorizationError,
});

export const WsServerGetSharedUsageRpc = Rpc.make(WS_METHODS.serverGetSharedUsage, {
  payload: Schema.Struct({}),
  success: SharedUsageSnapshot,
  error: EnvironmentAuthorizationError,
});

export const WsServerResetSharedUsageRpc = Rpc.make(WS_METHODS.serverResetSharedUsage, {
  payload: SharedUsageResetInput,
  success: SharedUsageSnapshot,
  error: EnvironmentAuthorizationError,
});

export const WsServerGetProcessDiagnosticsRpc = Rpc.make(WS_METHODS.serverGetProcessDiagnostics, {
  payload: Schema.Struct({}),
  success: ServerProcessDiagnosticsResult,
  error: EnvironmentAuthorizationError,
});

export const WsServerGetProcessResourceHistoryRpc = Rpc.make(
  WS_METHODS.serverGetProcessResourceHistory,
  {
    payload: ServerProcessResourceHistoryInput,
    success: ServerProcessResourceHistoryResult,
    error: EnvironmentAuthorizationError,
  },
);

export const WsServerGetResourceTelemetryHistoryRpc = Rpc.make(
  WS_METHODS.serverGetResourceTelemetryHistory,
  {
    payload: ResourceTelemetryHistoryInput,
    success: ResourceTelemetryHistory,
    error: EnvironmentAuthorizationError,
  },
);

export const WsServerRetryResourceTelemetryRpc = Rpc.make(WS_METHODS.serverRetryResourceTelemetry, {
  payload: Schema.Struct({}),
  success: ResourceTelemetryRetryResult,
  error: EnvironmentAuthorizationError,
});

export const WsWebPushStatusRpc = Rpc.make(WS_METHODS.webPushStatus, {
  payload: WebPushStatusInput,
  success: WebPushStatus,
  error: Schema.Union([WebPushError, EnvironmentAuthorizationError]),
});

export const WsWebPushSubscribeRpc = Rpc.make(WS_METHODS.webPushSubscribe, {
  payload: WebPushSubscribeInput,
  success: Schema.Void,
  error: Schema.Union([WebPushError, EnvironmentAuthorizationError]),
});

export const WsWebPushUnsubscribeRpc = Rpc.make(WS_METHODS.webPushUnsubscribe, {
  payload: WebPushEndpointInput,
  success: Schema.Void,
  error: Schema.Union([WebPushError, EnvironmentAuthorizationError]),
});

export const WsWebPushTestRpc = Rpc.make(WS_METHODS.webPushTest, {
  payload: WebPushEndpointInput,
  success: Schema.Void,
  error: Schema.Union([WebPushError, EnvironmentAuthorizationError]),
});

export const WsServerStartStorageCleanupRpc = Rpc.make(WS_METHODS.serverStartStorageCleanup, {
  payload: StorageCleanupStartInput,
  success: StorageCleanupStartResult,
  error: Schema.Union([StorageCleanupStartError, EnvironmentAuthorizationError]),
});

export const WsServerAskChatsToCleanStorageRpc = Rpc.make(WS_METHODS.serverAskChatsToCleanStorage, {
  payload: StorageCleanupAskChatsInput,
  success: StorageCleanupAskChatsResult,
  error: Schema.Union([StorageCleanupStartError, EnvironmentAuthorizationError]),
});

export const WsServerProjectStorageRpc = Rpc.make(WS_METHODS.serverProjectStorage, {
  payload: ProjectStorageInput,
  success: ProjectStorageResult,
  error: Schema.Union([ProjectStorageError, EnvironmentAuthorizationError]),
});

export const WsServerGetDatabaseStorageRpc = Rpc.make(WS_METHODS.serverGetDatabaseStorage, {
  payload: Schema.Struct({}),
  success: DatabaseStorageStatus,
  error: Schema.Union([DatabaseStorageError, EnvironmentAuthorizationError]),
});

export const WsServerGetBackupWorktreesStatusRpc = Rpc.make(
  WS_METHODS.serverGetBackupWorktreesStatus,
  {
    payload: Schema.Struct({}),
    success: BackupWorktreesStatus,
    error: Schema.Union([ServerSettingsError, EnvironmentAuthorizationError]),
  },
);

export const WsServerGetGlobalStandingRulesStatusRpc = Rpc.make(
  WS_METHODS.serverGetGlobalStandingRulesStatus,
  {
    payload: Schema.Struct({}),
    success: GlobalStandingRulesStatus,
    error: EnvironmentAuthorizationError,
  },
);

export const WsServerImportGlobalStandingRulesRpc = Rpc.make(
  WS_METHODS.serverImportGlobalStandingRules,
  {
    payload: GlobalStandingRulesImportInput,
    success: GlobalStandingRulesImportResult,
    error: Schema.Union([GlobalStandingRulesError, EnvironmentAuthorizationError]),
  },
);

export const WsServerPreviewChatHistoryCleanupRpc = Rpc.make(
  WS_METHODS.serverPreviewChatHistoryCleanup,
  {
    payload: ChatHistoryCleanupPreviewInput,
    success: ChatHistoryCleanupPreview,
    error: Schema.Union([ChatHistoryCleanupError, EnvironmentAuthorizationError]),
  },
);

export const WsServerDeleteChatHistoryRpc = Rpc.make(WS_METHODS.serverDeleteChatHistory, {
  payload: ChatHistoryCleanupInput,
  success: ChatHistoryCleanupResult,
  error: Schema.Union([ChatHistoryCleanupError, EnvironmentAuthorizationError]),
});

/** Compacts the database at the server's next start; returns the updated status. */
export const WsServerScheduleDatabaseCompactionRpc = Rpc.make(
  WS_METHODS.serverScheduleDatabaseCompaction,
  {
    payload: Schema.Struct({}),
    success: DatabaseStorageStatus,
    error: Schema.Union([DatabaseStorageError, EnvironmentAuthorizationError]),
  },
);

export const WsServerCancelDatabaseCompactionRpc = Rpc.make(
  WS_METHODS.serverCancelDatabaseCompaction,
  {
    payload: Schema.Struct({}),
    success: DatabaseStorageStatus,
    error: Schema.Union([DatabaseStorageError, EnvironmentAuthorizationError]),
  },
);

/** Checkpoints the write-ahead log and returns free pages to the disk now, within a time budget. */
export const WsServerReclaimDatabaseSpaceRpc = Rpc.make(WS_METHODS.serverReclaimDatabaseSpace, {
  payload: Schema.Struct({}),
  success: DatabaseReclaimResult,
  error: Schema.Union([DatabaseStorageError, EnvironmentAuthorizationError]),
});

export const WsServerStartHostRepairRpc = Rpc.make(WS_METHODS.serverStartHostRepair, {
  payload: HostRepairStartInput,
  success: HostRepairStartResult,
  error: Schema.Union([HostRepairStartError, EnvironmentAuthorizationError]),
});

export const WsServerSignalProcessRpc = Rpc.make(WS_METHODS.serverSignalProcess, {
  payload: ServerSignalProcessInput,
  success: ServerSignalProcessResult,
  error: EnvironmentAuthorizationError,
});

export const WsServerReportClientActivityRpc = Rpc.make(WS_METHODS.serverReportClientActivity, {
  payload: ClientActivityReportInput,
  error: EnvironmentAuthorizationError,
});

export const WsServerReportHostPowerStateRpc = Rpc.make(WS_METHODS.serverReportHostPowerState, {
  payload: HostPowerSnapshot,
  error: EnvironmentAuthorizationError,
});

export const WsServerGetBackgroundPolicyRpc = Rpc.make(WS_METHODS.serverGetBackgroundPolicy, {
  payload: Schema.Struct({}),
  success: BackgroundPolicySnapshot,
  error: EnvironmentAuthorizationError,
});

// The host's desktop app shares its saved connections with the host's clients.
export const WsRelayedEnvironmentsPublishRpc = Rpc.make(WS_METHODS.relayedEnvironmentsPublish, {
  payload: RelayedEnvironmentsPublishInput,
  error: EnvironmentAuthorizationError,
});

export const WsSubscribeRelayedEnvironmentsRpc = Rpc.make(WS_METHODS.subscribeRelayedEnvironments, {
  payload: Schema.Struct({}),
  success: RelayedEnvironmentList,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export const WsSubscribeServerConfigRpc = Rpc.make(WS_METHODS.subscribeServerConfig, {
  // A client that understands `providerStatusesPatch` says so; a server that
  // predates it ignores the key and keeps sending full `providerStatuses`.
  payload: Schema.Struct({ acceptsProviderPatches: Schema.optionalKey(Schema.Boolean) }),
  success: ServerConfigStreamEvent,
  error: Schema.Union([KeybindingsConfigError, ServerSettingsError, EnvironmentAuthorizationError]),
  stream: true,
});

export const WsSubscribeServerLifecycleRpc = Rpc.make(WS_METHODS.subscribeServerLifecycle, {
  payload: Schema.Struct({}),
  success: ServerLifecycleStreamEvent,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export const WsSubscribeAuthAccessRpc = Rpc.make(WS_METHODS.subscribeAuthAccess, {
  payload: Schema.Struct({}),
  success: AuthAccessStreamEvent,
  error: Schema.Union([AuthAccessStreamError, EnvironmentAuthorizationError]),
  stream: true,
});

export const WsSubscribeBackgroundPolicyRpc = Rpc.make(WS_METHODS.subscribeBackgroundPolicy, {
  payload: Schema.Struct({}),
  success: BackgroundPolicySnapshot,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export const WsSubscribeResourceTelemetryRpc = Rpc.make(WS_METHODS.subscribeResourceTelemetry, {
  payload: Schema.Struct({}),
  success: ResourceTelemetrySnapshot,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export const WsSubscribeHostVitalsRpc = Rpc.make(WS_METHODS.subscribeHostVitals, {
  payload: Schema.Struct({}),
  success: HostVitals,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export const WsSubscribeAppUpdateRpc = Rpc.make(WS_METHODS.subscribeAppUpdate, {
  payload: Schema.Struct({}),
  success: AppUpdateStatus,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export const WsAppUpdateCommandRpc = Rpc.make(WS_METHODS.appUpdateCommand, {
  payload: AppUpdateCommandInput,
  success: AppUpdateStatus,
  error: EnvironmentAuthorizationError,
});
