import {
  AntigravitySettings,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/unstable/process/ChildProcess";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";
import { groupAntigravityModels, splitAntigravityModel } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ProviderDriverError } from "../Errors.ts";
import { getProviderOrchestrationCapabilities } from "../providerCapabilities.ts";
import { makeManagedServerProvider } from "../makeManagedServerProvider.ts";
import {
  isCommandMissingCause,
  parseGenericCliVersion,
  spawnAndCollect,
} from "../providerSnapshot.ts";
import { defaultProviderContinuationIdentity, type ProviderDriver } from "../ProviderDriver.ts";
import { mergeProviderInstanceEnvironment } from "../ProviderInstanceEnvironment.ts";
import {
  createProviderVersionAdvisory,
  makeScriptInstalledProviderMaintenanceResolver,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "../providerMaintenance.ts";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "../providerUpdateSettings.ts";
import { parseAntigravityModelsOutput, type AntigravityModel } from "../antigravityProtocol.ts";
import { ANTIGRAVITY_DRIVER_KIND } from "../antigravityRuntime.ts";
import { makeAntigravityAdapter } from "../Layers/AntigravityAdapter.ts";
import { makeAntigravityTextGeneration } from "../../textGeneration/AntigravityTextGeneration.ts";

import {
  makeAntigravityAccountAuth,
  readAntigravityAuthStatus,
} from "../antigravityAccountAuth.ts";
import type { AntigravityAccountUsage } from "../antigravityUsage.ts";

const decodeSettings = Schema.decodeSync(AntigravitySettings);

/** `agy` ships only through Google's install script; there is no npm package. */
export const AntigravityProviderMaintenance = makeScriptInstalledProviderMaintenanceResolver({
  provider: ANTIGRAVITY_DRIVER_KIND,
  installScript: {
    lockKey: "antigravity-install",
    posix: {
      executable: "bash",
      args: ["-lc", "curl -fsSL https://antigravity.google/cli/install.sh | bash"],
    },
    windows: {
      executable: "powershell",
      args: ["-NoProfile", "-Command", "irm https://antigravity.google/cli/install.ps1 | iex"],
    },
  },
  // Homebrew also ships it, as a cask that copies the same binary into its `bin`.
  homebrewCask: "antigravity-cli",
  // install.sh writes one file: `~/.local/bin/agy`.
  standaloneInstall: ({ commandPath, realPath }) =>
    realPath.endsWith("/.local/bin/agy")
      ? [
          ...(commandPath === realPath ? [] : [{ path: commandPath, type: "file" as const }]),
          { path: realPath, type: "file" as const },
        ]
      : null,
});

export const AntigravityProbeTimeout = Context.Reference<Duration.Input>(
  "server/provider/Drivers/AntigravityProbeTimeout",
  {
    defaultValue: () => "20 seconds",
  },
);

export type AntigravityDriverEnv =
  | ServerConfig
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | BackgroundPolicy.BackgroundPolicy
  | ServerSettingsService;

function buildAntigravityModels(
  discovered: ReadonlyArray<AntigravityModel>,
  customModels: ReadonlyArray<string>,
): ReadonlyArray<ServerProviderModel> {
  return [
    ...groupAntigravityModels(discovered),
    ...customModels
      .filter(
        (slug) =>
          !discovered.some(
            (model) =>
              splitAntigravityModel(model.slug).model === splitAntigravityModel(slug).model,
          ),
      )
      .map((slug) => ({
        slug,
        name: slug,
        isCustom: true,
        isDefault: false,
        capabilities: null,
      })),
  ];
}

export const AntigravityDriver: ProviderDriver<AntigravitySettings, AntigravityDriverEnv> = {
  driverKind: ANTIGRAVITY_DRIVER_KIND,
  metadata: { displayName: "Antigravity", supportsMultipleInstances: true },
  configSchema: AntigravitySettings,
  defaultConfig: () => decodeSettings({}),
  create: Effect.fn("AntigravityDriver.create")(function* (input) {
    const serverConfig = yield* ServerConfig;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const serverSettings = yield* ServerSettingsService;
    const probeTimeout = yield* AntigravityProbeTimeout;
    const environment = mergeProviderInstanceEnvironment(input.environment);
    const binaryPath = input.config.binaryPath || "agy";
    const effectiveConfig = {
      ...input.config,
      enabled: input.enabled,
    } satisfies AntigravitySettings;
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: ANTIGRAVITY_DRIVER_KIND,
      instanceId: input.instanceId,
    });
    // Retain the last confirmed models, version, auth identity, and usage
    // across transient CLI timeouts so a busy host never wipes the model
    // picker, drops auth to unknown, or blanks the usage bar to "Unavailable".
    // Cleared if the binary disappears (ENOENT), is disabled, or explicitly
    // reports signed-out.
    let lastDiscoveredModels: ReadonlyArray<AntigravityModel> = [];
    let lastKnownVersion: string | null = null;
    let lastKnownAuth: { readonly email: string | null } | null = null;
    let lastKnownUsage: {
      readonly accountEmail: string | null;
      readonly usage: AntigravityAccountUsage;
      readonly reportedAt: string;
    } | null = null;
    let recycleWarmSessions: (() => Effect.Effect<void>) | undefined;

    const buildSnapshot = (fields: {
      readonly installed: boolean;
      readonly version: string | null;
      readonly status: ServerProvider["status"];
      readonly auth: ServerProvider["auth"];
      readonly checkedAt: string;
      readonly message: string;
      readonly models: ReadonlyArray<ServerProviderModel>;
      readonly accountUsage?: unknown;
      readonly accountUsageReportedAt?: string;
      readonly accountUsageStatus?: ServerProvider["accountUsageStatus"];
    }): ServerProvider => ({
      instanceId: input.instanceId,
      driver: ANTIGRAVITY_DRIVER_KIND,
      displayName: input.displayName ?? "Antigravity",
      ...(input.accentColor ? { accentColor: input.accentColor } : {}),
      continuation: { groupKey: continuationIdentity.continuationKey },
      badgeLabel: "AGY",
      enabled: input.enabled,
      installed: fields.installed,
      version: fields.version,
      status: fields.status,
      auth: fields.auth,
      checkedAt: fields.checkedAt,
      ...(fields.accountUsage !== undefined
        ? {
            accountUsage: fields.accountUsage,
            ...(fields.accountUsageReportedAt
              ? { accountUsageReportedAt: fields.accountUsageReportedAt }
              : {}),
          }
        : {}),
      ...(fields.accountUsageStatus !== undefined
        ? { accountUsageStatus: fields.accountUsageStatus }
        : {}),
      message: fields.message,
      availability: "available",
      showInteractionModeToggle: true,
      requiresNewThreadForModelChange: false,
      models: fields.models,
      slashCommands: [],
      skills: [],
      runtimeCapabilities: {
        taskStop: true,
        threadRollback: false,
        threadFork: false,
        textGeneration: true,
        modelSwitchRequiresNewThread: false,
        sharedBackend:
          getProviderOrchestrationCapabilities(ANTIGRAVITY_DRIVER_KIND).supportsSharedBackend,
      },
    });

    const retainedAuth = (): ServerProvider["auth"] =>
      lastKnownAuth !== null
        ? {
            status: "authenticated",
            type: "Google account",
            ...(lastKnownAuth.email ? { email: lastKnownAuth.email } : {}),
          }
        : { status: "unknown" };

    const probe = Effect.fn("AntigravityDriver.probe")(
      function* (): Effect.fn.Return<ServerProvider> {
        const checkedAt = DateTime.formatIso(yield* DateTime.now);
        if (!input.enabled) {
          lastKnownAuth = null;
          lastKnownUsage = null;
          return buildSnapshot({
            installed: false,
            version: null,
            status: "disabled",
            auth: { status: "unknown" },
            checkedAt,
            message: "Antigravity is disabled in Solla Code settings.",
            models: buildAntigravityModels([], input.config.customModels),
          });
        }

        const runProbe = Effect.fn("AntigravityDriver.runProbe")(function* (args: string[]) {
          return yield* resolveSpawnCommand(binaryPath, args, { env: environment }).pipe(
            Effect.flatMap((command) =>
              spawnAndCollect(
                binaryPath,
                ChildProcess.make(command.command, command.args, {
                  env: environment,
                  extendEnv: false,
                  shell: command.shell,
                  forceKillAfter: "2 seconds",
                }),
              ),
            ),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.timeoutOption(probeTimeout),
            Effect.result,
          );
        });

        // Probe `--version` first (~50ms): avoids spawning `models` and `/usage`
        // when the binary is missing, and reduces triple cold-start contention.
        const versionResult = yield* runProbe(["--version"]);
        if (Result.isFailure(versionResult)) {
          const missing = isCommandMissingCause(versionResult.failure);
          if (missing) {
            lastDiscoveredModels = [];
            lastKnownVersion = null;
            lastKnownAuth = null;
            lastKnownUsage = null;
          }
          return buildSnapshot({
            installed: !missing,
            version: missing ? null : lastKnownVersion,
            status: missing ? "error" : "warning",
            auth: missing ? { status: "unknown" } : retainedAuth(),
            checkedAt,
            ...(!missing && lastKnownUsage !== null
              ? {
                  accountUsage: lastKnownUsage.usage,
                  accountUsageReportedAt: lastKnownUsage.reportedAt,
                }
              : {}),
            ...(!missing
              ? {
                  accountUsageStatus: {
                    state: "error" as const,
                    message:
                      lastKnownUsage !== null
                        ? "Antigravity status check could not finish. Showing last confirmed usage while Solla Code retries."
                        : "Antigravity status check could not finish. Solla Code will retry automatically.",
                  },
                }
              : {}),
            message: missing
              ? "Install Antigravity, then sign in from this card."
              : "Antigravity CLI status check could not finish. Refresh to try again.",
            models: buildAntigravityModels(
              missing ? [] : lastDiscoveredModels,
              input.config.customModels,
            ),
          });
        }
        if (Option.isNone(versionResult.success)) {
          // A timeout proves the process spawned and was slow on a busy host,
          // never that `agy` is uninstalled.
          return buildSnapshot({
            installed: true,
            version: lastKnownVersion,
            status: "warning",
            auth: retainedAuth(),
            checkedAt,
            ...(lastKnownUsage !== null
              ? {
                  accountUsage: lastKnownUsage.usage,
                  accountUsageReportedAt: lastKnownUsage.reportedAt,
                }
              : {}),
            accountUsageStatus: {
              state: "error",
              message:
                lastKnownUsage !== null
                  ? "Antigravity status check timed out. Showing last confirmed usage while Solla Code retries."
                  : "Antigravity status check timed out. Solla Code will retry automatically.",
            },
            message: "Antigravity CLI status check timed out. Refresh to try again.",
            models: buildAntigravityModels(lastDiscoveredModels, input.config.customModels),
          });
        }

        const versionOutput = versionResult.success.value;
        const versionReady = versionOutput.code === 0;
        const parsedVersion = versionReady ? parseGenericCliVersion(versionOutput.stdout) : null;
        if (parsedVersion) {
          lastKnownVersion = parsedVersion;
        }

        // Run `models` and `/usage` sequentially rather than concurrently so
        // two cold `agy` Go binaries do not contend on disk, cache, or keyring
        // locks at the same instant on busy hosts (especially Windows).
        const modelsResult = yield* runProbe(["models"]);

        const readAuthOnce = () =>
          readAntigravityAuthStatus({
            binaryPath,
            environment,
            timeout: probeTimeout,
            cliVersion: parsedVersion,
          }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
            Effect.result,
          );
        let authResult = yield* readAuthOnce();
        const authNeedsRetry =
          authResult._tag === "Failure" ||
          (!authResult.success.loggedIn && !authResult.success.unauthenticated);
        if (authNeedsRetry) {
          yield* Effect.sleep("250 millis");
          authResult = yield* readAuthOnce();
        }

        const authData = authResult._tag === "Success" ? authResult.success : null;
        const authTimedOut =
          authResult._tag === "Failure" && authResult.failure._tag === "TimeoutError";
        const finishedAt = DateTime.formatIso(yield* DateTime.now);

        let auth: ServerProvider["auth"];
        let accountUsage: AntigravityAccountUsage | undefined;
        let accountUsageReportedAt: string | undefined;
        let accountUsageStatus: ServerProvider["accountUsageStatus"];

        if (authData !== null && authData.loggedIn) {
          const previousEmail = lastKnownAuth?.email ?? null;
          const resolvedEmail = authData.accountLabel ?? lastKnownAuth?.email ?? null;
          const accountChanged =
            previousEmail !== null &&
            resolvedEmail !== null &&
            resolvedEmail.toLowerCase() !== previousEmail.toLowerCase();
          if (
            lastKnownUsage !== null &&
            resolvedEmail !== null &&
            lastKnownUsage.accountEmail !== null &&
            resolvedEmail.toLowerCase() !== lastKnownUsage.accountEmail.toLowerCase()
          ) {
            lastKnownUsage = null;
          }
          lastKnownAuth = { email: resolvedEmail };
          if (accountChanged && recycleWarmSessions) {
            // The host signed into a different account (e.g. from an external
            // terminal). Recycle warm `agy acp` processes so they do not stay
            // pinned to the old account or write its refreshed token back over
            // the OS credential store.
            yield* recycleWarmSessions().pipe(Effect.ignore);
          }
          if (authData.accountUsage !== undefined) {
            lastKnownUsage = {
              accountEmail: resolvedEmail,
              usage: authData.accountUsage,
              reportedAt: finishedAt,
            };
          }
          auth = {
            status: "authenticated",
            type: "Google account",
            ...(resolvedEmail ? { email: resolvedEmail } : {}),
          };
          accountUsage = lastKnownUsage?.usage;
          accountUsageReportedAt = lastKnownUsage?.reportedAt;
          accountUsageStatus =
            accountUsage !== undefined
              ? { state: "available" }
              : {
                  state: "unavailable",
                  message: "Antigravity did not report quota windows for this account yet.",
                };
        } else if (authData !== null && authData.unauthenticated) {
          const wasAuthenticated = lastKnownAuth !== null;
          lastKnownAuth = null;
          lastKnownUsage = null;
          if (wasAuthenticated && recycleWarmSessions) {
            yield* recycleWarmSessions().pipe(Effect.ignore);
          }
          auth = { status: "unauthenticated" };
          accountUsageStatus = {
            state: "unavailable",
            message: "Sign in to Antigravity to view account usage.",
          };
        } else {
          // Transient `/usage` timeout or non-auth failure: retain the last
          // confirmed account and usage reading (with its original timestamp)
          // instead of flashing "Unavailable" while Solla Code retries.
          auth = retainedAuth();
          accountUsage = lastKnownUsage?.usage;
          accountUsageReportedAt = lastKnownUsage?.reportedAt;
          accountUsageStatus = {
            state: "error",
            message:
              accountUsage !== undefined
                ? authTimedOut
                  ? "Antigravity usage check timed out. Showing last confirmed usage while Solla Code retries."
                  : "Antigravity usage check did not respond. Showing last confirmed usage while Solla Code retries."
                : authTimedOut
                  ? "Antigravity usage check timed out. Solla Code will retry automatically."
                  : "Antigravity usage check could not finish. Solla Code will retry automatically.",
          };
        }

        const modelsTimedOut =
          Result.isSuccess(modelsResult) && Option.isNone(modelsResult.success);
        const modelsTransientFailure =
          Result.isFailure(modelsResult) && !isCommandMissingCause(modelsResult.failure);
        const modelsOutput =
          Result.isSuccess(modelsResult) && Option.isSome(modelsResult.success)
            ? modelsResult.success.value
            : null;
        const modelsReady = modelsOutput !== null && modelsOutput.code === 0;
        const discoveredModels = modelsReady
          ? parseAntigravityModelsOutput(modelsOutput.stdout)
          : modelsTimedOut || modelsTransientFailure
            ? lastDiscoveredModels
            : [];
        if (modelsReady) {
          lastDiscoveredModels = discoveredModels;
        }

        const available = versionReady && modelsReady;
        const transientModelsIssue = versionReady && (modelsTimedOut || modelsTransientFailure);
        const status: ServerProvider["status"] = available
          ? "ready"
          : transientModelsIssue
            ? "warning"
            : "error";
        const message = available
          ? "Uses your Antigravity CLI sign-in. Headless approvals follow CLI policy; Full access permits all tools."
          : transientModelsIssue
            ? modelsTimedOut
              ? "Antigravity model list check timed out. The next provider refresh will try again."
              : "Antigravity model list check could not finish. The next provider refresh will try again."
            : "Antigravity is installed, but its CLI check failed. Refresh to try again.";

        return buildSnapshot({
          installed: true,
          version: parsedVersion,
          status,
          auth,
          checkedAt: finishedAt,
          ...(accountUsage !== undefined
            ? {
                accountUsage,
                ...(accountUsageReportedAt ? { accountUsageReportedAt } : {}),
              }
            : {}),
          accountUsageStatus,
          message,
          models: buildAntigravityModels(discoveredModels, input.config.customModels),
        });
      },
    );

    const maintenanceCapabilities = yield* resolveProviderMaintenanceCapabilitiesEffect(
      AntigravityProviderMaintenance,
      { binaryPath, env: environment },
    );
    /**
     * The probe's reading plus how the CLI stands on the host right now: how
     * to install it when it is missing and how it would be removed when it is
     * there. Read afresh each time, since either can change under a running
     * instance.
     */
    const probeWithMaintenance = Effect.gen(function* () {
      const snapshot = yield* probe();
      const capabilities = maintenanceCapabilities.refresh
        ? yield* maintenanceCapabilities.refresh
        : maintenanceCapabilities;
      return {
        ...snapshot,
        versionAdvisory: createProviderVersionAdvisory({
          driver: ANTIGRAVITY_DRIVER_KIND,
          currentVersion: snapshot.version,
          checkedAt: snapshot.checkedAt,
          maintenanceCapabilities: capabilities,
        }),
      } satisfies ServerProvider;
    });

    // Use the shared managed provider loop (just like Claude/Codex/Cursor/Grok)
    // so transient timeouts get a 2-minute stabilization grace window, serialized
    // refreshes, fast transient retries, and usage-drift chasing.
    const snapshotSettings = makeProviderSnapshotSettingsSource(effectiveConfig, serverSettings);
    const managedSnapshot = yield* makeManagedServerProvider<
      ProviderSnapshotSettings<AntigravitySettings>
    >({
      maintenanceCapabilities,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: () => probeWithMaintenance,
      refreshOnCreate: false,
      checkProvider: probeWithMaintenance,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: ANTIGRAVITY_DRIVER_KIND,
            instanceId: input.instanceId,
            detail: `Failed to build Antigravity snapshot: ${cause.message ?? String(cause)}`,
            cause,
          }),
      ),
    );

    const adapter = yield* makeAntigravityAdapter({
      instanceId: input.instanceId,
      binaryPath,
      environment,
      cwd: serverConfig.cwd,
      attachmentsDir: serverConfig.attachmentsDir,
    });
    recycleWarmSessions = adapter.recycleWarmSessions;
    const textGeneration = yield* makeAntigravityTextGeneration(
      { ...input.config, binaryPath },
      environment,
    );
    const baseAccountAuth = makeAntigravityAccountAuth({
      binaryPath,
      environment,
      cwd: serverConfig.cwd,
    });
    const accountAuth: typeof baseAccountAuth = {
      switchAccount: (switchInput) =>
        Effect.gen(function* () {
          // Close idle warm `agy acp` processes before sign-out/sign-in so none
          // of them can refresh the old account's OAuth token back into the OS
          // credential store while the user is signing into the new account.
          yield* adapter.recycleWarmSessions().pipe(Effect.ignore);
          const status = yield* baseAccountAuth.switchAccount(switchInput);
          const switchedEmail = status.accountLabel ?? null;
          const switchedAt = DateTime.formatIso(yield* DateTime.now);
          lastKnownAuth = status.loggedIn ? { email: switchedEmail } : null;
          lastKnownUsage =
            status.loggedIn && status.accountUsage !== undefined
              ? {
                  accountEmail: switchedEmail,
                  usage: status.accountUsage,
                  reportedAt: switchedAt,
                }
              : null;
          // Recycle again after sign-in so any process that became idle during
          // OAuth also closes immediately and active turns are marked to recycle.
          yield* adapter.recycleWarmSessions().pipe(Effect.ignore);
          return status;
        }),
    };
    return {
      instanceId: input.instanceId,
      driverKind: ANTIGRAVITY_DRIVER_KIND,
      continuationIdentity,
      displayName: input.displayName,
      accentColor: input.accentColor,
      enabled: input.enabled,
      adapter,
      accountAuth,
      textGeneration,
      snapshot: {
        maintenanceCapabilities: managedSnapshot.maintenanceCapabilities,
        getSnapshot: managedSnapshot.getSnapshot,
        refresh: managedSnapshot.refresh,
        get streamChanges() {
          return managedSnapshot.streamChanges;
        },
      },
    };
  }),
};
