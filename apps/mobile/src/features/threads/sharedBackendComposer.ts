import type { MenuAction } from "@react-native-menu/menu";
import {
  findSharedBackendPolicyConflicts,
  isProviderSharedBackendSupported,
  isSharedBackendChatMode,
  resolveSharedBackendModelSelection,
  selectInstanceSharedBackendSummary,
  type SharedBackendSettingsLike,
  type ThreadSharedBackendState,
} from "@t3tools/client-runtime/state/shared-backend-selectors";
import {
  ProviderInstanceId,
  type ModelAccessPolicy,
  type ModelSelection,
  type ProviderOptionDescriptor,
  type ServerProvider,
  type SharedBackendStatusSnapshot,
} from "@t3tools/contracts";

import type { ModelOption, ProviderGroup } from "../../lib/modelOptions";
import { buildProviderOptionMenuActions } from "../../lib/providerOptions";

export interface ComposerModelPillBadge {
  readonly text: string;
  readonly tone: "accent" | "warning" | "danger" | "neutral";
}

export interface SharedBackendQueueBannerState {
  readonly phase: "queued" | "draining";
  readonly label: string;
  readonly tone: "warning" | "neutral";
  readonly showCancel: boolean;
}

export type ParsedComposerModelMenuEvent =
  | { readonly kind: "model-restrictions" }
  | { readonly kind: "switch-shared-provider"; readonly instanceId: ProviderInstanceId }
  | { readonly kind: "change-shared-model"; readonly modelKey: string }
  | { readonly kind: "select-model"; readonly modelKey: string };

/**
 * Formats the compact pill badge displayed inside the Mobile composer's model
 * selector when Shared Backend Chat Mode is active. Returns `null` in Standard
 * mode so Standard-mode chrome stays 100% unchanged.
 */
export function formatComposerModelPillBadge(input: {
  readonly settings: SharedBackendSettingsLike | null | undefined;
  readonly snapshot: SharedBackendStatusSnapshot | null | undefined;
  readonly provider: ServerProvider | null | undefined;
}): ComposerModelPillBadge | null {
  if (!isSharedBackendChatMode(input.settings) || !input.provider) {
    return null;
  }
  const summary = selectInstanceSharedBackendSummary(
    input.snapshot,
    input.settings,
    input.provider,
  );
  if (!summary.supported) {
    return { text: "Dedicated", tone: "neutral" };
  }
  if (summary.poolState === "error") {
    return { text: "Shared · Error", tone: "danger" };
  }
  if (summary.poolState === "rotating") {
    return { text: "Shared · Rotating", tone: "accent" };
  }
  if (summary.queuedThreadCount > 0) {
    return {
      text: `Shared · ${summary.activeThreadCount}/${summary.maxActiveThreads} · +${summary.queuedThreadCount}q`,
      tone: "warning",
    };
  }
  if (summary.activeThreadCount > 0) {
    return {
      text: `Shared · ${summary.activeThreadCount}/${summary.maxActiveThreads}`,
      tone: "accent",
    };
  }
  if (summary.poolState === "draining" || summary.drainingThreadCount > 0) {
    return { text: "Shared · Draining", tone: "warning" };
  }
  return {
    text: `Shared · 0/${summary.maxActiveThreads}`,
    tone: "accent",
  };
}

/**
 * Builds the native model picker menu actions for both thread and new-task
 * composers. Preserves exact existing Standard-mode actions when
 * `chatMode !== "shared-backend"`.
 */
export function buildComposerModelMenuActions(input: {
  readonly providerGroups: ReadonlyArray<ProviderGroup>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly currentModelSelection: ModelSelection | null;
  readonly settings: SharedBackendSettingsLike | null | undefined;
  readonly snapshot: SharedBackendStatusSnapshot | null | undefined;
  readonly isModelAllowed?: (selection: ModelSelection) => boolean;
}): MenuAction[] {
  const { currentModelSelection, isModelAllowed, providerGroups, providers, settings, snapshot } =
    input;

  if (!isSharedBackendChatMode(settings)) {
    return providerGroups.map((group) => ({
      id: `provider:${group.providerKey}`,
      title: group.providerLabel,
      subtitle: group.models.find(
        (model) =>
          currentModelSelection !== null &&
          model.selection.instanceId === currentModelSelection.instanceId &&
          model.selection.model === currentModelSelection.model,
      )?.label,
      subactions: group.models.map((option) => ({
        id: `model:${option.key}`,
        title: option.label,
        ...(isModelAllowed ? { attributes: { disabled: !isModelAllowed(option.selection) } } : {}),
        state:
          currentModelSelection !== null &&
          option.selection.instanceId === currentModelSelection.instanceId &&
          option.selection.model === currentModelSelection.model
            ? ("on" as const)
            : undefined,
      })),
    }));
  }

  return providerGroups.map((group) => {
    const provider = providers.find((entry) => entry.instanceId === group.providerKey);
    if (provider && isProviderSharedBackendSupported(provider)) {
      const summary = selectInstanceSharedBackendSummary(snapshot, settings, provider);
      const sharedSelection =
        summary.modelSelection ??
        resolveSharedBackendModelSelection(settings, providers, provider.instanceId);
      const sharedOption =
        sharedSelection !== null
          ? group.models.find((option) => option.selection.model === sharedSelection.model)
          : undefined;
      const sharedModelLabel =
        sharedOption?.label ?? sharedSelection?.model ?? group.models[0]?.label ?? "Default";
      const isSelectedInstance = currentModelSelection?.instanceId === provider.instanceId;

      const subactions: MenuAction[] = [];
      if (!isSelectedInstance && sharedSelection !== null) {
        subactions.push({
          id: `shared-provider:${provider.instanceId}`,
          title: `Use ${group.providerLabel} Shared Backend`,
          subtitle: sharedModelLabel,
          ...(isModelAllowed ? { attributes: { disabled: !isModelAllowed(sharedSelection) } } : {}),
        });
      }

      // Shared-model entries sit directly under the provider group: Android's
      // native menu cannot nest a submenu inside a submenu, so a third level
      // would render as a dead leaf there.
      for (const option of group.models) {
        const isCurrentShared = sharedSelection?.model === option.selection.model;
        subactions.push({
          id: `shared-model:${option.key}`,
          title: option.label,
          subtitle: isCurrentShared
            ? "Current shared model"
            : `Shared model · updates all chats on ${group.providerLabel}`,
          ...(isModelAllowed
            ? { attributes: { disabled: !isModelAllowed(option.selection) } }
            : {}),
          state: isCurrentShared ? ("on" as const) : undefined,
        });
      }

      return {
        id: `provider:${group.providerKey}`,
        title: group.providerLabel,
        subtitle: `${sharedModelLabel} · ${summary.badgeText}`,
        subactions,
      };
    }

    const selectedInGroup = group.models.find(
      (model) =>
        currentModelSelection !== null &&
        model.selection.instanceId === currentModelSelection.instanceId &&
        model.selection.model === currentModelSelection.model,
    );
    return {
      id: `provider:${group.providerKey}`,
      title: group.providerLabel,
      subtitle: selectedInGroup ? `${selectedInGroup.label} · Dedicated` : "Dedicated",
      subactions: group.models.map((option) => ({
        id: `model:${option.key}`,
        title: option.label,
        subtitle: "Dedicated session",
        ...(isModelAllowed ? { attributes: { disabled: !isModelAllowed(option.selection) } } : {}),
        state:
          currentModelSelection !== null &&
          option.selection.instanceId === currentModelSelection.instanceId &&
          option.selection.model === currentModelSelection.model
            ? ("on" as const)
            : undefined,
      })),
    };
  });
}

/**
 * Builds provider-option menu actions (e.g., reasoning effort), adding clear
 * pool-scoped labeling when changing options on a Shared Backend provider.
 * Leaves Standard mode and Dedicated providers 100% unchanged.
 */
export function buildComposerProviderOptionMenuActions(input: {
  readonly descriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly settings: SharedBackendSettingsLike | null | undefined;
  readonly provider: ServerProvider | null | undefined;
}): ReadonlyArray<MenuAction> {
  const baseActions = buildProviderOptionMenuActions(input.descriptors);
  if (
    !isSharedBackendChatMode(input.settings) ||
    !isProviderSharedBackendSupported(input.provider)
  ) {
    return baseActions;
  }
  return baseActions.map((action) => ({
    ...action,
    subtitle: action.subtitle ? `${action.subtitle} · Shared (all chats)` : "Shared (all chats)",
  }));
}

export function parseComposerModelMenuEvent(event: string): ParsedComposerModelMenuEvent | null {
  if (event === "model-restrictions") {
    return { kind: "model-restrictions" };
  }
  if (event.startsWith("shared-provider:")) {
    const raw = event.slice("shared-provider:".length).trim();
    if (raw.length === 0) return null;
    return { kind: "switch-shared-provider", instanceId: ProviderInstanceId.make(raw) };
  }
  if (event.startsWith("shared-model:")) {
    const modelKey = event.slice("shared-model:".length);
    return modelKey.length > 0 ? { kind: "change-shared-model", modelKey } : null;
  }
  if (event.startsWith("model:")) {
    const modelKey = event.slice("model:".length);
    return modelKey.length > 0 ? { kind: "select-model", modelKey } : null;
  }
  return null;
}

/**
 * Builds pool-scoped confirmation copy before updating a supporting provider's
 * shared model or effort from a chat/draft composer.
 */
export function buildSharedModelUpdateConfirmation(input: {
  readonly providerLabel: string;
  readonly nextModelLabel: string;
  readonly nextSelection: ModelSelection;
  readonly optionChangeSummary?: string | null;
  readonly threadModelPolicies?: Readonly<Record<string, ModelAccessPolicy>> | null;
}): { readonly title: string; readonly message: string } {
  const conflicts = findSharedBackendPolicyConflicts(
    input.threadModelPolicies,
    input.nextSelection,
  );
  const conflictNote =
    conflicts.length > 0
      ? `\n\n${conflicts.length} ${conflicts.length === 1 ? "chat has" : "chats have"} model restrictions that conflict with ${input.nextModelLabel} and will fall back or require updating restrictions.`
      : "";

  if (input.optionChangeSummary) {
    return {
      title: `Update ${input.providerLabel} Shared Backend?`,
      message: `Changing ${input.optionChangeSummary} updates the shared backend for all chats using ${input.providerLabel}.${conflictNote}`,
    };
  }

  return {
    title: `Update ${input.providerLabel} Shared Backend?`,
    message: `Switching to ${input.nextModelLabel} updates the shared backend model for all chats using ${input.providerLabel}. In-flight turns finish safely before rotating.${conflictNote}`,
  };
}

/**
 * Derives the honest queued-for-slot / draining status banner shown above the
 * mobile thread composer while waiting on or draining from a Shared Backend slot.
 */
export function resolveSharedBackendQueueBanner(
  state: ThreadSharedBackendState | null | undefined,
): SharedBackendQueueBannerState | null {
  if (!state) return null;
  if (state.phase === "queued") {
    return {
      phase: "queued",
      label: state.statusLabel,
      tone: "warning",
      showCancel: true,
    };
  }
  if (state.phase === "draining") {
    return {
      phase: "draining",
      label: state.statusLabel,
      tone: "neutral",
      showCancel: true,
    };
  }
  return null;
}

export function findOptionLabelForSelection(
  options: ReadonlyArray<ModelOption>,
  selection: ModelSelection | null | undefined,
): string | null {
  if (!selection) return null;
  return (
    options.find(
      (option) =>
        option.selection.instanceId === selection.instanceId &&
        option.selection.model === selection.model,
    )?.label ?? selection.model
  );
}
