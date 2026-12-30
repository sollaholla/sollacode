import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import {
  AuthTerminalOperateScope,
  GlobalStandingRulesError,
  NonNegativeInt,
  ProviderAccountSwitchError,
  WS_METHODS,
  type CodexResetFeedStatus,
  type ServerConfigStreamCodexResetFeedStatusEvent,
  type ServerConfigStreamProviderStatusesEvent,
  type ServerConfigStreamProviderStatusesPatchEvent,
} from "@t3tools/contracts";
import {
  ServerSettingsError,
  type ServerSettings as ServerSettingsValue,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { HttpClient } from "effect/unstable/http";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { serverSettingsPatchRequiresTerminalScope } from "../../auth/RpcAuthorization.ts";
import { FollowUpSuggestions } from "../../composer/FollowUpSuggestions.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as Keybindings from "../../keybindings.ts";
import { listAllCatalogMcpTools } from "../../mcp/McpToolCatalog.ts";
import * as ExternalLauncher from "../../process/externalLauncher.ts";
import {
  CodexResetFeedWatcher,
  codexResetFeedStatusEquals,
} from "../../provider/CodexResetFeedWatcher.ts";
import { GlobalStandingRules } from "../../provider/globalStandingRules.ts";
import { ProviderNewModelWatcher } from "../../provider/ProviderNewModelWatcher.ts";
import * as ProviderRegistry from "../../provider/Services/ProviderRegistry.ts";
import type * as ProviderAccountSwitch from "../../provider/providerAccountSwitch.ts";
import * as ProviderMaintenanceRunner from "../../provider/providerMaintenanceRunner.ts";
import {
  diffProviderStatuses,
  rememberProviderStatuses,
  type ProviderStatusMemory,
} from "../../provider/providerStatusPatch.ts";
import { announceUsageReset } from "../../provider/usageResetNotice.ts";
import { RelayedEnvironments } from "../../relay/RelayedEnvironments.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ServerSelfUpdate from "../../service/selfUpdate.ts";
import * as SourceControlDiscovery from "../../sourceControl/SourceControlDiscovery.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import { checkBackupWorktreesDir, readBackupWorktreesStatus } from "../../vibe/vibeStorage.ts";
import { CONNECT_PROVIDER_REFRESH_MAX_AGE_MS, PROVIDER_STATUS_DEBOUNCE_MS } from "../helpers.ts";
import { type ServerWsHandlers, type WsRpcSessionContext } from "../shared.ts";

type ConfigAndProviderServerHandlers = Pick<
  ServerWsHandlers,
  | typeof WS_METHODS.serverProbe
  | typeof WS_METHODS.serverGetConfig
  | typeof WS_METHODS.serverRefreshProviders
  | typeof WS_METHODS.serverCheckCodexResetFeed
  | typeof WS_METHODS.serverConsumeProviderUsageReset
  | typeof WS_METHODS.serverForgetProviderPastAccount
  | typeof WS_METHODS.serverImportProviderAccountHistory
  | typeof WS_METHODS.serverStartProviderAccountSwitch
  | typeof WS_METHODS.serverLegacyStartProviderAccountSwitch
  | typeof WS_METHODS.serverCreateClaudeAccount
  | typeof WS_METHODS.serverGetProviderAccountSwitch
  | typeof WS_METHODS.serverOpenProviderAccountSwitchAuthLink
  | typeof WS_METHODS.serverSubmitProviderAccountSwitchCode
  | typeof WS_METHODS.serverCancelProviderAccountSwitch
  | typeof WS_METHODS.serverUpdateProvider
  | typeof WS_METHODS.serverUpdateServer
  | typeof WS_METHODS.serverUpsertKeybinding
  | typeof WS_METHODS.serverRemoveKeybinding
  | typeof WS_METHODS.serverGetSettings
  | typeof WS_METHODS.serverUpdateSettings
  | typeof WS_METHODS.serverGetBackupWorktreesStatus
  | typeof WS_METHODS.serverGetGlobalStandingRulesStatus
  | typeof WS_METHODS.serverImportGlobalStandingRules
  | typeof WS_METHODS.voiceTranscriptCorrect
  | typeof WS_METHODS.composerFollowUpSuggestion
  | typeof WS_METHODS.serverDiscoverSourceControl
  | typeof WS_METHODS.subscribeServerConfig
>;

export const makeConfigAndProviderServerHandlers = (
  ctx: WsRpcSessionContext,
  deps: {
    readonly providerAccountSwitch: ProviderAccountSwitch.ProviderAccountSwitch["Service"];
  },
) =>
  Effect.gen(function* () {
    const { observeRpcEffect, observeRpcStreamEffect } = ctx;
    const { providerAccountSwitch } = deps;
    const keybindings = yield* Keybindings.Keybindings;
    const externalLauncher = yield* ExternalLauncher.ExternalLauncher;
    const textGeneration = yield* TextGeneration.TextGeneration;
    const followUpSuggestions = yield* FollowUpSuggestions;
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    const globalStandingRules = yield* Effect.serviceOption(GlobalStandingRules);
    const codexResetFeedWatcher = yield* Effect.serviceOption(CodexResetFeedWatcher);
    const providerNewModelWatcher = yield* Effect.serviceOption(ProviderNewModelWatcher);
    const providerMaintenanceRunner = yield* ProviderMaintenanceRunner.ProviderMaintenanceRunner;
    const serverSelfUpdate = yield* ServerSelfUpdate.ServerSelfUpdate;
    const config = yield* ServerConfig.ServerConfig;
    const hostPlatform = yield* HostProcessPlatform;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const httpClient = yield* HttpClient.HttpClient;
    const sourceControlDiscovery = yield* SourceControlDiscovery.SourceControlDiscovery;
    const relayedEnvironments = yield* RelayedEnvironments;

    const hasTerminalAccess = ctx.currentSession.scopes.includes(AuthTerminalOperateScope);
    const redactSettings = (settings: ServerSettingsValue) =>
      ServerSettings.redactServerSettingsForClient(settings, { showHostPaths: hasTerminalAccess });
    const backupFolderOptions = {
      primaryWorktreesDir: config.worktreesDir,
      stateDir: config.stateDir,
      baseDir: config.baseDir,
      platform: hostPlatform,
    };
    /**
     * Refuses a backup worktrees folder that can't be used, and creates one that
     * can. An unchanged folder passes, so other settings save while its drive is away.
     */
    const checkBackupFolder = Effect.fn("Ws.checkBackupFolder")(function* (
      patch: ServerSettingsPatch,
    ) {
      const requested = patch.backupWorktreesDir;
      if (!requested) return patch;
      const saved = yield* serverSettings.getSettings;
      if (requested === saved.backupWorktreesDir) return patch;
      const checked = yield* checkBackupWorktreesDir(requested, backupFolderOptions);
      if (!checked.ok)
        return yield* new ServerSettingsError({
          settingsPath: "backup worktrees folder",
          operation: "normalize",
          detail: checked.reason,
          cause: "The backup worktrees folder was refused.",
        });
      return { ...patch, backupWorktreesDir: checked.path };
    });

    const loadServerConfig = Effect.gen(function* () {
      // Fetched concurrently: none of these reads depend on another, and
      // this handshake gates every thread subscription on connect — the
      // client keeps "Catching up…" on screen until it answers — so each
      // serialized read here was pure added latency on every reconnect.
      // Editor discovery is the slow one (a PATH scan per editor); it is
      // cached process-wide by ExternalLauncher, so only the first connect
      // after startup pays for it at all.
      const [keybindingsConfig, providers, rawSettings, environment, auth, codexResetFeedStatus] =
        yield* Effect.all(
          [
            keybindings.loadConfigState,
            providerRegistry.getProviders,
            serverSettings.getSettings,
            serverEnvironment.getDescriptor,
            serverAuth.getDescriptor(),
            Option.isSome(codexResetFeedWatcher)
              ? codexResetFeedWatcher.value.getStatus
              : Effect.void,
          ],
          { concurrency: "unbounded" },
        );
      const settings = redactSettings(rawSettings);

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
        vibeBoards: true,
        vibeBoardSnooze: true,
        vibeMergeAfter: true,
        vibeContainedIn: true,
        vibeMergeGroups: true,
        vibeMergeAnyway: true,
        vibeContinueAnyway: true,
        vibeSwitchPausedModel: true,
        providerAccountManagement: true,
        threadResumeCompletionMarker: true,
        ...(codexResetFeedStatus !== undefined ? { codexResetFeedStatus } : {}),
        storageCleanupThreads: true,
        storageCleanupAskChats: true,
        sollaToolMentions: listAllCatalogMcpTools().map(({ category, name, summary }) => ({
          category,
          name,
          summary,
        })),
      };
    });

    const handlers: ConfigAndProviderServerHandlers = {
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
      [WS_METHODS.serverCheckCodexResetFeed]: (_input) =>
        observeRpcEffect(
          WS_METHODS.serverCheckCodexResetFeed,
          Option.isSome(codexResetFeedWatcher)
            ? codexResetFeedWatcher.value.checkNow
            : Effect.succeed({
                state: "disabled" as const,
                handles: [],
                consecutiveFailures: NonNegativeInt.make(0),
              }),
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
      [WS_METHODS.serverForgetProviderPastAccount]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverForgetProviderPastAccount,
          providerRegistry.forgetPastAccount(input).pipe(Effect.as({})),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverImportProviderAccountHistory]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverImportProviderAccountHistory,
          providerRegistry.importAccountHistory(input.accounts).pipe(Effect.as({})),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverStartProviderAccountSwitch]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverStartProviderAccountSwitch,
          providerAccountSwitch.start(input),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverLegacyStartProviderAccountSwitch]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverLegacyStartProviderAccountSwitch,
          providerAccountSwitch.start({ ...input, intent: "sign-in", legacyClient: true }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverCreateClaudeAccount]: () =>
        observeRpcEffect(
          WS_METHODS.serverCreateClaudeAccount,
          Effect.scoped(
            Effect.gen(function* () {
              const changes = yield* providerRegistry.subscribeChanges;
              const created = yield* serverSettings.createClaudeAccount;
              const currentProviders = yield* providerRegistry.getProviders;
              if (currentProviders.some((provider) => provider.instanceId === created.instanceId)) {
                return created;
              }
              yield* changes.pipe(
                Stream.filter((providers) =>
                  providers.some((provider) => provider.instanceId === created.instanceId),
                ),
                Stream.runHead,
                Effect.timeoutOption(Duration.seconds(5)),
              );
              return created;
            }),
          ),
          {
            "rpc.aggregate": "server",
          },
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
            const isActive =
              state !== null &&
              (state.status === "logging_out" ||
                state.status === "starting_login" ||
                state.status === "waiting_for_authentication" ||
                state.status === "waiting_for_code" ||
                state.status === "refreshing_account");
            if (!state || !isActive || !state.authUrl) {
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
          serverSettings.getSettings.pipe(Effect.map(redactSettings)),
          {
            "rpc.aggregate": "server",
          },
        ),
      [WS_METHODS.serverUpdateSettings]: ({ patch }) =>
        observeRpcEffect(
          WS_METHODS.serverUpdateSettings,
          Effect.suspend(() => {
            const update = Effect.gen(function* () {
              if (patch.providerInstances !== undefined) {
                return yield* new ServerSettingsError({
                  settingsPath: "provider settings",
                  operation: "normalize",
                  detail: "Update your Solla Code client to edit provider instances safely.",
                  cause: "The client sent a complete provider map without a revision.",
                });
              }
              const checked = yield* checkBackupFolder(patch);
              return redactSettings(yield* serverSettings.updateSettings(checked));
            });
            return serverSettingsPatchRequiresTerminalScope(patch)
              ? ctx.authorizeEffect(AuthTerminalOperateScope, update)
              : update;
          }),
          {
            "rpc.aggregate": "server",
          },
        ),
      [WS_METHODS.serverGetBackupWorktreesStatus]: (_input) =>
        observeRpcEffect(
          WS_METHODS.serverGetBackupWorktreesStatus,
          Effect.gen(function* () {
            if (!hasTerminalAccess) return { state: "noAccess" as const };
            const { backupWorktreesDir } = yield* serverSettings.getSettings;
            return yield* readBackupWorktreesStatus(backupWorktreesDir, backupFolderOptions);
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverGetGlobalStandingRulesStatus]: (_input) =>
        observeRpcEffect(
          WS_METHODS.serverGetGlobalStandingRulesStatus,
          Effect.gen(function* () {
            if (!hasTerminalAccess) return { state: "noAccess" as const };
            if (Option.isNone(globalStandingRules)) {
              return {
                state: "ready" as const,
                files: [],
                hasDrift: false,
                activeFallbackSource: null,
              };
            }
            return yield* globalStandingRules.value.inspectStatus;
          }),
          { "rpc.aggregate": "server" },
        ),
      [WS_METHODS.serverImportGlobalStandingRules]: (input) =>
        observeRpcEffect(
          WS_METHODS.serverImportGlobalStandingRules,
          Effect.gen(function* () {
            if (Option.isNone(globalStandingRules)) {
              return yield* new GlobalStandingRulesError({
                detail: "Native global rule inspection is unavailable on this server.",
              });
            }
            return yield* globalStandingRules.value.importFromSource(input.source);
          }),
          { "rpc.aggregate": "server" },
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
            const subscribedKeybindingsChanges = yield* keybindings.subscribeChanges;
            const keybindingsUpdates = subscribedKeybindingsChanges.pipe(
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
              Stream.map(redactSettings),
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

            // Refresh Codex catalogs even on quick reconnects. Keep the age
            // gate for other CLIs so reconnect loops do not launch them all.
            yield* providerRegistry
              .refreshStale(CONNECT_PROVIDER_REFRESH_MAX_AGE_MS, { onConnect: true })
              .pipe(Effect.ignoreCause({ log: true }), Effect.forkScoped);

            const lastSentCodexResetFeedStatus = yield* Ref.make<CodexResetFeedStatus | undefined>(
              undefined,
            );

            const codexResetTweetUpdates = Option.isSome(codexResetFeedWatcher)
              ? (yield* codexResetFeedWatcher.value.subscribeAlerts).pipe(
                  Stream.map((alert) => ({
                    version: 1 as const,
                    type: "codexResetTweet" as const,
                    payload: { alert },
                  })),
                )
              : Stream.empty;

            const codexResetFeedStatusUpdates = Option.isSome(codexResetFeedWatcher)
              ? (yield* codexResetFeedWatcher.value.subscribeStatus).pipe(
                  Stream.filterMapEffect((status) =>
                    Ref.modify(
                      lastSentCodexResetFeedStatus,
                      (
                        previous,
                      ): readonly [
                        Result.Result<ServerConfigStreamCodexResetFeedStatusEvent, void>,
                        CodexResetFeedStatus | undefined,
                      ] =>
                        codexResetFeedStatusEquals(previous, status)
                          ? [Result.failVoid, previous]
                          : [
                              Result.succeed({
                                version: 1 as const,
                                type: "codexResetFeedStatus" as const,
                                payload: { status },
                              }),
                              status,
                            ],
                    ),
                  ),
                )
              : Stream.empty;

            const providerNewModelsUpdates = Option.isSome(providerNewModelWatcher)
              ? (yield* providerNewModelWatcher.value.subscribeAlerts).pipe(
                  Stream.map((alert) => ({
                    version: 1 as const,
                    type: "providerNewModels" as const,
                    payload: { alert },
                  })),
                )
              : Stream.empty;

            const liveUpdates = Stream.merge(
              providerNewModelsUpdates,
              Stream.merge(
                codexResetFeedStatusUpdates,
                Stream.merge(
                  codexResetTweetUpdates,
                  Stream.merge(
                    editorUpdates,
                    Stream.merge(
                      keybindingsUpdates,
                      Stream.merge(providerStatuses, settingsUpdates),
                    ),
                  ),
                ),
              ),
            );

            const snapshotConfig = yield* loadServerConfig;
            yield* Ref.set(lastSentProviders, rememberProviderStatuses(snapshotConfig.providers));
            yield* Ref.set(lastSentCodexResetFeedStatus, snapshotConfig.codexResetFeedStatus);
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
    };
    return handlers;
  });
