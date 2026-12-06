import { type ClaudeSettings } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Result from "effect/Result";
import type { ChildProcessSpawner } from "effect/unstable/process";

import { ServerSettingsService } from "../../serverSettings.ts";
import { discoverClaudeSkills, discoverSollaClaudeSkills } from "../Drivers/ClaudeSkills.ts";
import {
  buildServerProvider,
  isCommandMissingCause,
  parseGenericCliVersion,
  providerModelsFromSettings,
  type ServerProviderDraft,
} from "../providerSnapshot.ts";
import {
  apiProviderAuthMetadata,
  buildClaudeCapabilitiesProbeQueryOptions,
  CLAUDE_CAPABILITIES_PROBE_SETTING_SOURCES,
  CLAUDE_SIGNED_OUT_MESSAGE,
  claudeAuthMetadata,
  type ClaudeCapabilitiesProbe,
  dedupeSlashCommands,
  isSignedOutClaudeAccount,
  probeClaudeCapabilities,
  probeClaudeVersion,
} from "./claudeProvider/capabilitiesProbe.ts";
import {
  BUILT_IN_CLAUDE_MODELS,
  DEFAULT_CLAUDE_MODEL_CAPABILITIES,
  getBuiltInClaudeModelsForVersion,
  getClaudeModelCapabilities,
  isClaudeAutoEffort,
  isClaudeUltracodeEffort,
  mergeClaudeDiscoveredModels,
  normalizeClaudeCliEffort,
  resolveClaudeApiModelId,
  resolveClaudeContextWindow,
  resolveClaudeEffort,
  resolveClaudeVersionUpgradeMessage,
} from "./claudeProvider/modelCatalog.ts";

export {
  buildClaudeCapabilitiesProbeQueryOptions,
  CLAUDE_CAPABILITIES_PROBE_SETTING_SOURCES,
  getClaudeModelCapabilities,
  isClaudeAutoEffort,
  isClaudeUltracodeEffort,
  mergeClaudeDiscoveredModels,
  normalizeClaudeCliEffort,
  probeClaudeCapabilities,
  resolveClaudeApiModelId,
  resolveClaudeContextWindow,
  resolveClaudeEffort,
};

const CLAUDE_PRESENTATION = {
  displayName: "Claude",
  showInteractionModeToggle: true,
} as const;

export const checkClaudeProviderStatus = Effect.fn("checkClaudeProviderStatus")(function* (
  claudeSettings: ClaudeSettings,
  resolveCapabilities?: (
    claudeSettings: ClaudeSettings,
  ) => Effect.Effect<ClaudeCapabilitiesProbe | undefined>,
  environment?: NodeJS.ProcessEnv,
  cwd?: string,
): Effect.fn.Return<
  ServerProviderDraft,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const resolvedEnvironment = environment ?? process.env;
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const allModels = providerModelsFromSettings(
    BUILT_IN_CLAUDE_MODELS,
    claudeSettings.customModels,
    DEFAULT_CLAUDE_MODEL_CAPABILITIES,
  );

  if (!claudeSettings.enabled) {
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: false,
      checkedAt,
      models: allModels,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Claude is disabled in Solla Code settings.",
      },
    });
  }

  const versionProbe = yield* probeClaudeVersion(claudeSettings, resolvedEnvironment);

  if (Result.isFailure(versionProbe)) {
    const error = versionProbe.failure;
    yield* Effect.logWarning("Claude Agent CLI health check failed.", {
      errorTag: error._tag,
    });
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      models: allModels,
      probe: {
        installed: !isCommandMissingCause(error),
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: isCommandMissingCause(error)
          ? "Claude Agent CLI (`claude`) was not found on PATH."
          : "Failed to execute Claude Agent CLI health check.",
      },
    });
  }

  if (Option.isNone(versionProbe.success)) {
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      models: allModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message:
          "Claude Agent CLI is installed but failed to run. Timed out while running command.",
      },
    });
  }

  const version = versionProbe.success.value;
  const parsedVersion = parseGenericCliVersion(`${version.stdout}\n${version.stderr}`);
  if (version.code !== 0) {
    yield* Effect.logWarning("Claude Agent CLI version probe exited with a non-zero status.", {
      exitCode: version.code,
      stdoutLength: version.stdout.length,
      stderrLength: version.stderr.length,
    });
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      models: allModels,
      probe: {
        installed: true,
        version: parsedVersion,
        status: "error",
        auth: { status: "unknown" },
        message: "Claude Agent CLI is installed but failed to run.",
      },
    });
  }

  const versionUpgradeMessage = resolveClaudeVersionUpgradeMessage(parsedVersion);

  const capabilities = resolveCapabilities
    ? yield* resolveCapabilities(claudeSettings).pipe(Effect.orElseSucceed(() => undefined))
    : undefined;
  const discoveredModels = capabilities?.models ?? [];
  const modelsBySlug = new Map(
    getBuiltInClaudeModelsForVersion(parsedVersion).map((model) => [model.slug, model]),
  );
  for (const model of discoveredModels) modelsBySlug.set(model.slug, model);
  const models = providerModelsFromSettings(
    [...modelsBySlug.values()],
    claudeSettings.customModels,
    DEFAULT_CLAUDE_MODEL_CAPABILITIES,
  );
  // Solla's plugin skills join the picker while sessions load them.
  const serverSettings = yield* Effect.serviceOption(ServerSettingsService);
  const sollaSkillsOn = Option.isSome(serverSettings)
    ? yield* serverSettings.value.getSettings.pipe(
        Effect.map((current) => current.sollaSkills),
        Effect.orElseSucceed(() => true),
      )
    : false;
  const skills = [
    ...(yield* discoverClaudeSkills(claudeSettings, cwd, resolvedEnvironment)),
    ...(sollaSkillsOn ? yield* discoverSollaClaudeSkills() : []),
  ];
  const slashCommands = capabilities?.slashCommands ?? [];
  const dedupedSlashCommands = dedupeSlashCommands(slashCommands);

  if (!capabilities) {
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      models,
      slashCommands: dedupedSlashCommands,
      skills,
      probe: {
        installed: true,
        version: parsedVersion,
        status: "warning",
        auth: { status: "unknown" },
        message: "Could not verify Claude authentication status from initialization result.",
      },
    });
  }

  if (isSignedOutClaudeAccount(capabilities)) {
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: claudeSettings.enabled,
      checkedAt,
      models,
      slashCommands: dedupedSlashCommands,
      skills,
      probe: {
        installed: true,
        version: parsedVersion,
        status: "error",
        auth: { status: "unauthenticated" },
        message: CLAUDE_SIGNED_OUT_MESSAGE,
      },
    });
  }

  const authMetadata =
    claudeAuthMetadata({
      subscriptionType: capabilities.subscriptionType,
      authMethod: capabilities.tokenSource,
    }) ?? apiProviderAuthMetadata(capabilities.apiProvider);
  return buildServerProvider({
    presentation: CLAUDE_PRESENTATION,
    enabled: claudeSettings.enabled,
    checkedAt,
    models,
    slashCommands: dedupedSlashCommands,
    skills,
    ...(capabilities.accountUsage
      ? {
          accountUsage: capabilities.accountUsage,
          accountUsageReportedAt: checkedAt,
        }
      : {}),
    probe: {
      installed: true,
      version: parsedVersion,
      status: "ready",
      auth: {
        status: "authenticated",
        ...(capabilities.email ? { email: capabilities.email } : {}),
        ...(authMetadata ? authMetadata : {}),
      },
      ...(versionUpgradeMessage ? { message: versionUpgradeMessage } : {}),
    },
  });
});

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

export const makePendingClaudeProvider = Effect.fn("makePendingClaudeProvider")(function* (
  claudeSettings: ClaudeSettings,
): Effect.fn.Return<ServerProviderDraft> {
  const checkedAt = yield* nowIso;
  const models = providerModelsFromSettings(
    BUILT_IN_CLAUDE_MODELS,
    claudeSettings.customModels,
    DEFAULT_CLAUDE_MODEL_CAPABILITIES,
  );

  if (!claudeSettings.enabled) {
    return buildServerProvider({
      presentation: CLAUDE_PRESENTATION,
      enabled: false,
      checkedAt,
      models,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "Claude is disabled in Solla Code settings.",
      },
    });
  }

  return buildServerProvider({
    presentation: CLAUDE_PRESENTATION,
    enabled: true,
    checkedAt,
    models,
    probe: {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Claude provider status has not been checked in this session yet.",
    },
  });
});
