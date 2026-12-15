import type {
  ModelCapabilities,
  ModelSelection,
  ProviderOptionSelections,
  ServerProvider,
} from "@t3tools/contracts";
import {
  buildProviderOptionSelectionsFromDescriptors,
  EFFORT_OPTION_DESCRIPTOR_IDS,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";
import { isProviderAvailable } from "@t3tools/shared/providerDriver";

import {
  isProviderSharedBackendSupported,
  isSharedBackendChatMode,
  resolveSharedBackendModelSelection,
  type SharedBackendSettingsLike,
} from "./sharedBackendSelectors.ts";

/**
 * Built-in drivers in the order Solla Code lists them. Server snapshots arrive
 * in no meaningful order, so defaults that took the first ready provider gave
 * a fresh install whichever one sorted first (often Antigravity).
 */
export const DEFAULT_PROVIDER_DRIVER_PREFERENCE: ReadonlyArray<string> = [
  "codex",
  "claudeAgent",
  "cursor",
  "grok",
  "opencode",
  "antigravity",
  "deepcode",
  "muse",
  "kimi",
];

/** Lower is preferred; drivers this build does not list sort last. */
export function providerDriverPreferenceRank(driver: string): number {
  const index = DEFAULT_PROVIDER_DRIVER_PREFERENCE.indexOf(driver);
  return index === -1 ? DEFAULT_PROVIDER_DRIVER_PREFERENCE.length : index;
}

export interface SharedBackendModelContext {
  readonly settings: SharedBackendSettingsLike | null | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
}

function normalizeOptionsForComparison(
  options: ProviderOptionSelections | undefined,
): ReadonlyArray<readonly [string, unknown]> {
  if (!options || options.length === 0) return [];
  return [...options]
    .toSorted((left, right) => left.id.localeCompare(right.id))
    .map((entry) => [entry.id, entry.value] as const);
}

/** Structural equality for `ModelSelection`, independent of option array order. */
export function areModelSelectionsEqual(
  left: ModelSelection | null | undefined,
  right: ModelSelection | null | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (left.instanceId !== right.instanceId || left.model !== right.model) return false;
  const leftOptions = normalizeOptionsForComparison(left.options);
  const rightOptions = normalizeOptionsForComparison(right.options);
  if (leftOptions.length !== rightOptions.length) return false;
  return leftOptions.every(
    ([id, value], index) =>
      rightOptions[index]?.[0] === id &&
      JSON.stringify(rightOptions[index]?.[1]) === JSON.stringify(value),
  );
}

/**
 * Normalizes a `ModelSelection` for the environment's active Chat Mode:
 * - Standard mode: returns `selection` unchanged.
 * - Shared Backend mode: routes supporting provider instances to their single
 *   effective shared model/effort while keeping non-supporting providers on
 *   normal per-chat selections.
 */
export function coerceSelectionForChatMode(
  selection: ModelSelection,
  context: SharedBackendModelContext | null | undefined,
): ModelSelection {
  if (!context || !isSharedBackendChatMode(context.settings)) {
    return selection;
  }
  const provider = context.providers.find((entry) => entry.instanceId === selection.instanceId);
  if (!isProviderSharedBackendSupported(provider)) {
    return selection;
  }
  const shared = resolveSharedBackendModelSelection(
    context.settings,
    context.providers,
    selection.instanceId,
  );
  if (!shared) {
    return selection;
  }
  return areModelSelectionsEqual(selection, shared) ? selection : shared;
}

function isSelectableDraftProvider(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    isProviderAvailable(provider) &&
    provider.auth.status !== "unauthenticated" &&
    provider.models.length > 0
  );
}

/**
 * Resolves the effective draft `ModelSelection` for new/draft chats:
 * - Standard mode: preserves `draftSelection ?? fallbackSelection ?? null`.
 * - Shared Backend mode: routes supporting provider instances to their shared
 *   backend model (and uses `sharedBackend.defaultInstanceId` or the highest-
 *   ranked supporting provider when no draft/fallback selection exists), while
 *   keeping non-supporting providers on normal per-chat behavior.
 */
export function resolveDraftModelSelection(input: {
  readonly draftSelection: ModelSelection | null | undefined;
  readonly fallbackSelection: ModelSelection | null | undefined;
  readonly settings: SharedBackendSettingsLike | null | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
}): ModelSelection | null {
  const candidate = input.draftSelection ?? input.fallbackSelection ?? null;
  if (!isSharedBackendChatMode(input.settings)) {
    return candidate;
  }
  if (candidate !== null) {
    return coerceSelectionForChatMode(candidate, {
      settings: input.settings,
      providers: input.providers,
    });
  }

  const selectable = input.providers.filter(isSelectableDraftProvider);
  const defaultInstanceId = input.settings?.sharedBackend?.defaultInstanceId ?? null;
  const preferredDefault =
    defaultInstanceId !== null
      ? selectable.find((provider) => provider.instanceId === defaultInstanceId)
      : undefined;
  if (preferredDefault) {
    if (isProviderSharedBackendSupported(preferredDefault)) {
      return resolveSharedBackendModelSelection(
        input.settings,
        input.providers,
        preferredDefault.instanceId,
      );
    }
    const model =
      preferredDefault.models.find((entry) => entry.isDefault) ?? preferredDefault.models[0];
    return model ? { instanceId: preferredDefault.instanceId, model: model.slug } : null;
  }

  const supporting = selectable
    .filter(isProviderSharedBackendSupported)
    .toSorted(
      (left, right) =>
        providerDriverPreferenceRank(left.driver) - providerDriverPreferenceRank(right.driver),
    );
  const firstSupporting = supporting[0];
  if (!firstSupporting) {
    return null;
  }
  return resolveSharedBackendModelSelection(
    input.settings,
    input.providers,
    firstSupporting.instanceId,
  );
}

/** Apply the selection default only when the user chooses a different model or instance. */
export function selectModelWithHighEffort(
  previous: ModelSelection | null | undefined,
  next: ModelSelection,
  capabilities: ModelCapabilities | null | undefined,
  sharedBackendContext?: SharedBackendModelContext | null,
): ModelSelection {
  if (sharedBackendContext && isSharedBackendChatMode(sharedBackendContext.settings)) {
    const provider = sharedBackendContext.providers.find(
      (entry) => entry.instanceId === next.instanceId,
    );
    if (isProviderSharedBackendSupported(provider)) {
      const shared = resolveSharedBackendModelSelection(
        sharedBackendContext.settings,
        sharedBackendContext.providers,
        next.instanceId,
      );
      if (shared) {
        return previous && areModelSelectionsEqual(previous, shared) ? previous : shared;
      }
    }
  }

  if (previous?.instanceId === next.instanceId && previous.model === next.model) {
    return previous;
  }
  if (!capabilities) return next;

  const descriptors = getProviderOptionDescriptors({
    caps: capabilities,
    selections: next.options,
  }).map((descriptor) =>
    descriptor.type === "select" &&
    EFFORT_OPTION_DESCRIPTOR_IDS.includes(descriptor.id) &&
    descriptor.options.some((option) => option.id === "high")
      ? { ...descriptor, currentValue: "high" }
      : descriptor,
  );
  const options = buildProviderOptionSelectionsFromDescriptors(descriptors);
  return {
    instanceId: next.instanceId,
    model: next.model,
    ...(options ? { options } : {}),
  };
}
