import { assignableProvider, isProviderDriverKind, isProviderAvailable } from "./providerDriver.ts";
import {
  DEFAULT_SHARED_USAGE_BUDGET_CONFIG,
  type ModelSelection,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  ServerSettings,
  type ServerSettingsPatch,
  type SharedBackendInstanceConfig,
  type SharedBackendSettings,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { deepMerge } from "./Struct.ts";
import { fromLenientJson } from "./schemaJson.ts";
import { createModelSelection, selectModelWithHighEffort } from "./model.ts";
import {
  getBackgroundActivityBaseProfile,
  normalizeBackgroundActivitySettings,
  normalizeServerBackgroundActivitySettings,
  resolveBackgroundActivitySettings,
} from "./backgroundActivitySettings.ts";

const ServerSettingsJson = fromLenientJson(ServerSettings);
const decodeServerSettingsJson = Schema.decodeUnknownOption(ServerSettingsJson);

type LegacyProviderSettings = ServerSettings["providers"][keyof ServerSettings["providers"]];

const getLegacyProviderSettings = (
  settings: ServerSettings,
  provider: ProviderDriverKind,
): LegacyProviderSettings | undefined =>
  (settings.providers as Record<string, LegacyProviderSettings | undefined>)[provider];

export function isModelSelectionProviderEnabled(
  settings: ServerSettings,
  selection: ModelSelection,
): boolean {
  const instanceConfig = Object.hasOwn(settings.providerInstances, selection.instanceId)
    ? settings.providerInstances[selection.instanceId]
    : undefined;
  if (instanceConfig !== undefined) {
    return instanceConfig.enabled ?? true;
  }

  return (
    isProviderDriverKind(selection.instanceId) &&
    getLegacyProviderSettings(settings, selection.instanceId)?.enabled === true
  );
}

/**
 * Resolve the model used by app-owned AI utilities such as title, plan, and
 * task drafting. The persisted field keeps its legacy name for settings-file
 * compatibility; callers use this helper so utility work cannot accidentally
 * inherit the model of whichever conversation happened to trigger it.
 */
export function resolveUtilityAiModelSelection(
  settings: Pick<ServerSettings, "textGenerationModelSelection">,
): ModelSelection {
  return settings.textGenerationModelSelection;
}

export function resolveSourceControlWriterModelSelection(
  settings: ServerSettings,
  providers?: ReadonlyArray<ServerProvider>,
): ModelSelection {
  const selection = settings.sourceControlWriterModelSelection;
  if (!selection || !isModelSelectionProviderEnabled(settings, selection)) {
    return resolveUtilityAiModelSelection(settings);
  }
  if (providers === undefined) {
    return selection;
  }

  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  return provider?.enabled === true && isProviderAvailable(provider)
    ? selection
    : resolveUtilityAiModelSelection(settings);
}

export interface PersistedServerObservabilitySettings {
  readonly otlpTracesUrl: string | undefined;
  readonly otlpMetricsUrl: string | undefined;
}

export function normalizePersistedServerSettingString(
  value: string | null | undefined,
): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function extractPersistedServerObservabilitySettings(input: {
  readonly observability?: {
    readonly otlpTracesUrl?: string;
    readonly otlpMetricsUrl?: string;
  };
}): PersistedServerObservabilitySettings {
  return {
    otlpTracesUrl: normalizePersistedServerSettingString(input.observability?.otlpTracesUrl),
    otlpMetricsUrl: normalizePersistedServerSettingString(input.observability?.otlpMetricsUrl),
  };
}

export function parsePersistedServerObservabilitySettings(
  raw: string,
): PersistedServerObservabilitySettings {
  const decoded = decodeServerSettingsJson(raw);
  if (Option.isSome(decoded)) {
    return extractPersistedServerObservabilitySettings(decoded.value);
  }
  return { otlpTracesUrl: undefined, otlpMetricsUrl: undefined };
}

function shouldReplaceTextGenerationModelSelection(
  patch: ServerSettingsPatch["textGenerationModelSelection"] | undefined,
): boolean {
  return Boolean(patch && (patch.instanceId !== undefined || patch.model !== undefined));
}

function mergeModelSelectionOptionsById(input: {
  current: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined;
  patch: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined;
}): Array<{ id: string; value: string | boolean }> | undefined {
  if (input.patch === undefined) {
    return input.current ? [...input.current] : undefined;
  }
  if (input.patch.length === 0) {
    return undefined;
  }

  const merged = new Map((input.current ?? []).map((selection) => [selection.id, selection.value]));
  for (const selection of input.patch) {
    merged.set(selection.id, selection.value);
  }
  return [...merged.entries()].map(([id, value]) => ({ id, value }));
}

const FORBIDDEN_INSTANCE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Resolve one default for the provider, independent of which chat asked first. */
export function defaultSharedProviderSelection(
  driver: ProviderDriverKind,
  providers: readonly ServerProvider[],
): ModelSelection | undefined {
  const accounts = providers.filter((p) => p.driver === driver && assignableProvider(p));
  const account = accounts.find((p) => String(p.instanceId) === driver) ?? accounts[0];
  if (!account) return undefined;
  const model = account.models.find((m) => m.isDefault) ?? account.models[0];
  if (!model) return undefined;
  return selectModelWithHighEffort(
    null,
    { instanceId: account.instanceId, model: model.slug },
    model.capabilities,
  );
}

/** A provider may redirect its own chats to a different account, never another driver. */
export function sharedProviderSelection(
  settings: Pick<ServerSettings, "chatMode" | "sharedBackend" | "providerInstances">,
  instanceId: ProviderInstanceId,
  providers: readonly ServerProvider[] = [],
): ModelSelection | undefined {
  if (settings.chatMode !== "shared-backend") return undefined;
  const driverFor = (id: ProviderInstanceId) =>
    providers.find((p) => p.instanceId === id)?.driver ??
    settings.providerInstances[id]?.driver ??
    String(id);
  const driver = driverFor(instanceId);
  if (!isProviderDriverKind(driver) || FORBIDDEN_INSTANCE_KEYS.has(driver)) return undefined;
  const choices = settings.sharedBackend.providerSelections;
  const choice = choices && Object.hasOwn(choices, driver) ? choices[driver] : undefined;
  if (choice && driverFor(choice.instanceId) === driver) return choice;
  return defaultSharedProviderSelection(driver, providers);
}

function mergeSharedBackendSettings(
  current: SharedBackendSettings,
  patch: NonNullable<ServerSettingsPatch["sharedBackend"]>,
): SharedBackendSettings {
  let instances = current.instances;
  if (patch.instances !== undefined) {
    const nextInstances: Record<string, SharedBackendInstanceConfig> = { ...current.instances };
    for (const [instanceId, instancePatch] of Object.entries(patch.instances)) {
      if (FORBIDDEN_INSTANCE_KEYS.has(instanceId)) continue;
      if (instancePatch === null || instancePatch.maxActiveThreads === null) {
        delete nextInstances[instanceId];
      } else if (instancePatch.maxActiveThreads !== undefined) {
        nextInstances[instanceId] = { maxActiveThreads: instancePatch.maxActiveThreads };
      }
    }
    instances = nextInstances as SharedBackendSettings["instances"];
  }

  let providerSelections = current.providerSelections;
  if (patch.providerSelections !== undefined) {
    const next: Record<string, ModelSelection> = { ...providerSelections };
    for (const [driver, selection] of Object.entries(patch.providerSelections)) {
      if (FORBIDDEN_INSTANCE_KEYS.has(driver) || !isProviderDriverKind(driver)) continue;
      if (selection === null) delete next[driver];
      else next[driver] = selection;
    }
    providerSelections = Object.keys(next).length ? next : undefined;
  }
  const usageBudget =
    patch.usageBudget === undefined
      ? current.usageBudget
      : {
          ...(current.usageBudget ?? DEFAULT_SHARED_USAGE_BUDGET_CONFIG),
          ...(patch.usageBudget.enabled !== undefined
            ? { enabled: patch.usageBudget.enabled }
            : {}),
          ...(patch.usageBudget.windowMinutes !== undefined
            ? { windowMinutes: patch.usageBudget.windowMinutes }
            : {}),
          ...(patch.usageBudget.maxWeightedUsage !== undefined
            ? { maxWeightedUsage: patch.usageBudget.maxWeightedUsage }
            : {}),
          ...(patch.usageBudget.maxModelCalls !== undefined
            ? { maxModelCalls: patch.usageBudget.maxModelCalls }
            : {}),
          ...(patch.usageBudget.sustainedBreachesRequired !== undefined
            ? { sustainedBreachesRequired: patch.usageBudget.sustainedBreachesRequired }
            : {}),
          ...(patch.usageBudget.cooldownMinutes !== undefined
            ? { cooldownMinutes: patch.usageBudget.cooldownMinutes }
            : {}),
        };
  return {
    ...(providerSelections ? { providerSelections } : {}),
    maxActiveThreads: patch.maxActiveThreads ?? current.maxActiveThreads,
    maxSubagents: patch.maxSubagents ?? current.maxSubagents,
    instances,
    ...(usageBudget ? { usageBudget } : {}),
  };
}

export function applyServerSettingsPatch(
  current: ServerSettings,
  patch: ServerSettingsPatch,
): ServerSettings {
  const selectionPatch = patch.textGenerationModelSelection;
  const {
    automaticGitFetchInterval,
    providerHealthRefreshInterval,
    backgroundActivityProfile,
    backgroundActivity,
    sharedBackend,
    orchestrator,
    providerApiKeyAccountAction: _writeOnlyProviderApiKeyAction,
    providerInstanceChanges,
    initializeAskFewerQuestions,
    ...patchForMerge
  } = patch;
  // Orchestrator API keys are write-only: they are carried by the patch so the
  // server can move them into provider-specific secret-store slots, but they
  // must never survive into `ServerSettings` (which is serialized and
  // broadcast to clients). Strip every legacy/current key field here.
  const orchestratorPatch = (() => {
    if (orchestrator === undefined) return undefined;
    const {
      apiKey: _legacyWriteOnly,
      openAiApiKey: _openAiWriteOnly,
      xaiApiKey: _xaiWriteOnly,
      ...rest
    } = orchestrator;
    return rest;
  })();
  const currentBackgroundActivity = normalizeServerBackgroundActivitySettings(current);
  const backgroundActivityPatch =
    backgroundActivityProfile !== undefined
      ? {
          schemaVersion: 1 as const,
          profile:
            automaticGitFetchInterval !== undefined || providerHealthRefreshInterval !== undefined
              ? ("custom" as const)
              : backgroundActivityProfile,
          ...(automaticGitFetchInterval !== undefined || providerHealthRefreshInterval !== undefined
            ? { baseProfile: backgroundActivityProfile }
            : {}),
          overrides: {
            ...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
            ...(providerHealthRefreshInterval !== undefined
              ? { providerHealthRefreshInterval }
              : {}),
          },
        }
      : automaticGitFetchInterval !== undefined || providerHealthRefreshInterval !== undefined
        ? {
            schemaVersion: 1 as const,
            profile: "custom" as const,
            baseProfile: getBackgroundActivityBaseProfile(currentBackgroundActivity),
            overrides: {
              ...(currentBackgroundActivity.profile === "custom"
                ? currentBackgroundActivity.overrides
                : {}),
              ...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
              ...(providerHealthRefreshInterval !== undefined
                ? { providerHealthRefreshInterval }
                : {}),
            },
          }
        : undefined;
  const next = deepMerge(current, patchForMerge);
  const nextWithReplacementsBase = {
    ...next,
    ...(initializeAskFewerQuestions && next.askFewerQuestionsEnabled === undefined
      ? { askFewerQuestionsEnabled: true }
      : {}),
    ...(patch.threadModelPolicies !== undefined
      ? { threadModelPolicies: { ...current.threadModelPolicies, ...patch.threadModelPolicies } }
      : {}),
    ...(backgroundActivity !== undefined
      ? {
          backgroundActivity: {
            ...deepMerge(currentBackgroundActivity, backgroundActivity),
            ...(backgroundActivity.overrides !== undefined
              ? { overrides: backgroundActivity.overrides }
              : {}),
          },
        }
      : { backgroundActivity: currentBackgroundActivity }),
    ...(backgroundActivity === undefined && backgroundActivityPatch !== undefined
      ? { backgroundActivity: backgroundActivityPatch }
      : {}),
    ...(patch.providerInstances !== undefined
      ? { providerInstances: patch.providerInstances }
      : {}),
    ...(sharedBackend !== undefined
      ? { sharedBackend: mergeSharedBackendSettings(current.sharedBackend, sharedBackend) }
      : {}),
    ...(orchestratorPatch !== undefined
      ? { orchestrator: deepMerge(current.orchestrator, orchestratorPatch) }
      : {}),
    ...(patch.sourceControlWriterModelSelection !== undefined
      ? { sourceControlWriterModelSelection: patch.sourceControlWriterModelSelection }
      : {}),
    ...(patch.sparkSummaryModelSelection !== undefined
      ? { sparkSummaryModelSelection: patch.sparkSummaryModelSelection }
      : {}),
    ...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
    ...(providerHealthRefreshInterval !== undefined ? { providerHealthRefreshInterval } : {}),
  };
  const changedProviderInstances =
    providerInstanceChanges === undefined
      ? undefined
      : new Map(Object.entries(nextWithReplacementsBase.providerInstances));
  if (changedProviderInstances && providerInstanceChanges) {
    for (const [instanceId, config] of Object.entries(providerInstanceChanges)) {
      if (config === null) changedProviderInstances.delete(instanceId);
      else changedProviderInstances.set(instanceId, config);
    }
  }
  const normalizedBackgroundActivity = normalizeBackgroundActivitySettings(
    nextWithReplacementsBase.backgroundActivity,
  );
  const resolvedBackgroundActivity = resolveBackgroundActivitySettings(
    normalizedBackgroundActivity,
  );
  const nextWithReplacements = {
    ...nextWithReplacementsBase,
    ...(changedProviderInstances === undefined
      ? {}
      : { providerInstances: Object.fromEntries(changedProviderInstances) }),
    backgroundActivity: normalizedBackgroundActivity,
    automaticGitFetchInterval: resolvedBackgroundActivity.automaticGitFetchInterval,
    providerHealthRefreshInterval: resolvedBackgroundActivity.providerHealthRefreshInterval,
    backgroundActivityProfile: resolvedBackgroundActivity.profile,
  };
  if (!selectionPatch) {
    return nextWithReplacements;
  }

  const instanceId = selectionPatch.instanceId ?? current.textGenerationModelSelection.instanceId;
  const model = selectionPatch.model ?? current.textGenerationModelSelection.model;
  const options = shouldReplaceTextGenerationModelSelection(selectionPatch)
    ? selectionPatch.options
    : mergeModelSelectionOptionsById({
        current: current.textGenerationModelSelection.options,
        patch: selectionPatch.options,
      });

  return {
    ...nextWithReplacements,
    textGenerationModelSelection: createModelSelection(instanceId, model, options),
  };
}
