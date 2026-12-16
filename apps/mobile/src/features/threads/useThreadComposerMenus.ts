import type { MenuAction } from "@react-native-menu/menu";
import {
  coerceSelectionForChatMode,
  selectModelWithHighEffort,
} from "@t3tools/client-runtime/state/model-selection";
import {
  findSharedBackendPolicyConflicts,
  isProviderSharedBackendSupported,
  isSharedBackendChatMode,
  resolveSharedBackendModelSelection,
  sharedBackendSettingsForThread,
} from "@t3tools/client-runtime/state/shared-backend-selectors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type {
  EnvironmentId,
  ModelSelection,
  OrchestrationThreadShell,
  ProviderInteractionMode,
  RuntimeMode,
  ServerConfig as T3ServerConfig,
  ServerSettings,
  SharedBackendStatusSnapshot,
} from "@t3tools/contracts";
import {
  modelAccessPoliciesAllow,
  threadModelPolicyChain,
} from "@t3tools/shared/modelAccessPolicy";
import { useCallback, useMemo } from "react";
import { Alert } from "react-native";

import { buildModelOptions, groupByProvider, providerDisplayLabel } from "../../lib/modelOptions";
import {
  applyProviderOptionMenuEvent,
  providerOptionsConfigurationLabel,
  resolveProviderOptionDescriptors,
} from "../../lib/providerOptions";
import { sharedBackendEnvironment } from "../../state/sharedBackend";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  buildComposerModelMenuActions,
  buildComposerProviderOptionMenuActions,
  buildSharedModelUpdateConfirmation,
  formatComposerModelPillBadge,
  parseComposerModelMenuEvent,
} from "./sharedBackendComposer";

const EMPTY_PROVIDERS: ReadonlyArray<NonNullable<T3ServerConfig>["providers"][number]> = [];

export function useThreadComposerMenus(input: {
  readonly environmentId: EnvironmentId;
  readonly selectedThread: OrchestrationThreadShell;
  readonly serverConfig: T3ServerConfig | null;
  readonly policySettings: ServerSettings;
  readonly policyThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly sharedBackendSnapshot?: SharedBackendStatusSnapshot | null;
  readonly onUpdateModelSelection: (modelSelection: ModelSelection) => void;
  readonly onUpdateRuntimeMode: (runtimeMode: RuntimeMode) => void;
  readonly onUpdateInteractionMode: (interactionMode: ProviderInteractionMode) => void;
  readonly onOpenModelPolicy: () => void;
}) {
  const {
    environmentId,
    onOpenModelPolicy,
    onUpdateInteractionMode,
    onUpdateModelSelection,
    onUpdateRuntimeMode,
    policySettings: environmentPolicySettings,
    policyThreads,
    selectedThread,
    serverConfig,
    sharedBackendSnapshot = null,
  } = input;

  const setSharedBackendInstanceModel = useAtomCommand(
    sharedBackendEnvironment.setSharedBackendInstanceModel,
  );
  const providers = serverConfig?.providers ?? EMPTY_PROVIDERS;
  // Side chats, agents and chats outside their provider's pooled access modes
  // read Standard mode, so they keep their own model instead of the pool's.
  const policySettings = useMemo(
    () =>
      sharedBackendSettingsForThread(
        environmentPolicySettings,
        selectedThread,
        providers.find(
          (provider) => provider.instanceId === selectedThread.modelSelection.instanceId,
        ),
      ),
    [environmentPolicySettings, providers, selectedThread],
  );
  const sharedBackendMode = isSharedBackendChatMode(policySettings);

  const currentModelSelection = useMemo(
    () =>
      sharedBackendMode
        ? coerceSelectionForChatMode(selectedThread.modelSelection, {
            settings: policySettings,
            providers,
          })
        : selectedThread.modelSelection,
    [policySettings, providers, selectedThread.modelSelection, sharedBackendMode],
  );
  const currentRuntimeMode = selectedThread.runtimeMode;
  const currentInteractionMode = selectedThread.interactionMode ?? "default";

  const currentProvider = useMemo(
    () =>
      providers.find((provider) => provider.instanceId === currentModelSelection.instanceId) ??
      null,
    [currentModelSelection.instanceId, providers],
  );
  const currentProviderUsesSharedBackend =
    sharedBackendMode && isProviderSharedBackendSupported(currentProvider);

  const modelPolicyChain = useMemo(
    () =>
      threadModelPolicyChain({
        threadId: selectedThread.id,
        policies: policySettings.threadModelPolicies,
        getParent: (id) => {
          const thread =
            id === selectedThread.id
              ? selectedThread
              : policyThreads.find(
                  (entry) => entry.environmentId === environmentId && entry.id === id,
                );
          return thread ? (thread.sideChatParentThreadId ?? null) : undefined;
        },
      }),
    [selectedThread, environmentId, policySettings.threadModelPolicies, policyThreads],
  );
  const isModelAllowed = useCallback(
    (selection: ModelSelection) =>
      (modelPolicyChain.complete || Object.keys(policySettings.threadModelPolicies).length === 0) &&
      modelAccessPoliciesAllow(modelPolicyChain.policies, selection),
    [modelPolicyChain, policySettings.threadModelPolicies],
  );
  const selectedModelBlocked = !isModelAllowed(currentModelSelection);
  const sharedBackendPolicyConflict = useMemo(() => {
    if (!currentProviderUsesSharedBackend || !modelPolicyChain.complete) {
      return null;
    }
    return (
      findSharedBackendPolicyConflicts(modelPolicyChain.policies, currentModelSelection)[0] ?? null
    );
  }, [
    currentModelSelection,
    currentProviderUsesSharedBackend,
    modelPolicyChain.complete,
    modelPolicyChain.policies,
  ]);

  // ── Model menu ───────────────────────────────────────────
  const modelOptions = useMemo(
    () => buildModelOptions(serverConfig, currentModelSelection),
    [serverConfig, currentModelSelection],
  );
  const providerGroups = useMemo(() => groupByProvider(modelOptions), [modelOptions]);
  const currentModelOption =
    modelOptions.find(
      (option) =>
        option.selection.instanceId === currentModelSelection.instanceId &&
        option.selection.model === currentModelSelection.model,
    ) ?? null;
  const modelPillBadge = useMemo(
    () =>
      formatComposerModelPillBadge({
        settings: policySettings,
        snapshot: sharedBackendSnapshot,
        provider: currentProvider,
      }),
    [currentProvider, policySettings, sharedBackendSnapshot],
  );
  const providerOptionDescriptors = useMemo(
    () =>
      resolveProviderOptionDescriptors({
        capabilities: currentModelOption?.capabilities,
        selections: currentModelSelection.options,
      }),
    [currentModelOption?.capabilities, currentModelSelection.options],
  );
  const configurationLabel = useMemo(
    () => providerOptionsConfigurationLabel(providerOptionDescriptors),
    [providerOptionDescriptors],
  );
  const modelMenuActions = useMemo<MenuAction[]>(
    () =>
      buildComposerModelMenuActions({
        providerGroups,
        providers,
        currentModelSelection,
        settings: policySettings,
        snapshot: sharedBackendSnapshot,
        isModelAllowed,
      }),
    [
      currentModelSelection,
      isModelAllowed,
      policySettings,
      providerGroups,
      providers,
      sharedBackendSnapshot,
    ],
  );

  // ── Options menu ─────────────────────────────────────────
  const optionsMenuActions = useMemo<MenuAction[]>(
    () => [
      ...buildComposerProviderOptionMenuActions({
        descriptors: providerOptionDescriptors,
        settings: policySettings,
        provider: currentProvider,
      }),
      {
        id: "options-runtime",
        title: "Runtime",
        subtitle:
          currentRuntimeMode === "approval-required"
            ? "Approve actions"
            : currentRuntimeMode === "auto-accept-edits"
              ? "Auto-accept edits"
              : currentRuntimeMode === "auto"
                ? "Auto"
                : "Full access",
        subactions: [
          { id: "options:runtime:approval-required", title: "Approve actions" },
          { id: "options:runtime:auto-accept-edits", title: "Auto-accept edits" },
          { id: "options:runtime:auto", title: "Auto" },
          { id: "options:runtime:full-access", title: "Full access" },
        ].map((option) => {
          const value = option.id.replace("options:runtime:", "");
          return {
            id: option.id,
            title: option.title,
            state: currentRuntimeMode === value ? ("on" as const) : undefined,
          };
        }),
      },
      {
        id: "options-interaction",
        title: "Interaction",
        subtitle: currentInteractionMode === "plan" ? "Plan" : "Default",
        subactions: [
          { id: "options:interaction:default", title: "Default" },
          { id: "options:interaction:plan", title: "Plan" },
        ].map((option) => {
          const value = option.id.replace("options:interaction:", "");
          return {
            id: option.id,
            title: option.title,
            state: currentInteractionMode === value ? ("on" as const) : undefined,
          };
        }),
      },
    ],
    [
      currentInteractionMode,
      currentProvider,
      currentRuntimeMode,
      policySettings,
      providerOptionDescriptors,
    ],
  );

  // ── Menu handlers ────────────────────────────────────────
  function handleModelMenuAction(event: string) {
    const parsed = parseComposerModelMenuEvent(event);
    if (!parsed) {
      return;
    }
    if (parsed.kind === "model-restrictions") {
      onOpenModelPolicy();
      return;
    }
    if (parsed.kind === "switch-shared-provider") {
      const sharedSelection = resolveSharedBackendModelSelection(
        policySettings,
        providers,
        parsed.instanceId,
      );
      if (sharedSelection && isModelAllowed(sharedSelection)) {
        onUpdateModelSelection(sharedSelection);
      }
      return;
    }
    if (parsed.kind === "change-shared-model") {
      const option = modelOptions.find((candidate) => candidate.key === parsed.modelKey);
      if (!option || !isModelAllowed(option.selection)) {
        return;
      }
      const existingShared = resolveSharedBackendModelSelection(
        policySettings,
        providers,
        option.selection.instanceId,
      );
      const nextSharedSelection = selectModelWithHighEffort(
        existingShared,
        option.selection,
        option.capabilities,
      );
      const provider = providers.find((entry) => entry.instanceId === option.selection.instanceId);
      const providerLabel = provider ? providerDisplayLabel(provider) : option.providerLabel;
      const confirmation = buildSharedModelUpdateConfirmation({
        providerLabel,
        nextModelLabel: option.label,
        nextSelection: nextSharedSelection,
        threadModelPolicies: policySettings.threadModelPolicies,
      });
      Alert.alert(confirmation.title, confirmation.message, [
        { text: "Cancel", style: "cancel" },
        {
          text: "Update shared model",
          onPress: () => {
            void setSharedBackendInstanceModel({
              environmentId,
              input: {
                instanceId: option.selection.instanceId,
                modelSelection: nextSharedSelection,
              },
            }).then((result) => {
              if (result._tag === "Success") {
                onUpdateModelSelection(nextSharedSelection);
              }
            });
          },
        },
      ]);
      return;
    }
    const option = modelOptions.find((candidate) => candidate.key === parsed.modelKey);
    if (option && isModelAllowed(option.selection)) {
      onUpdateModelSelection(
        selectModelWithHighEffort(
          currentModelSelection,
          option.selection,
          option.capabilities,
          sharedBackendMode ? { settings: policySettings, providers } : undefined,
        ),
      );
    }
  }

  function handleOptionsMenuAction(event: string) {
    const providerOptions = applyProviderOptionMenuEvent(providerOptionDescriptors, event);
    if (providerOptions) {
      const nextSelection: ModelSelection = {
        ...currentModelSelection,
        options: providerOptions,
      };
      if (currentProviderUsesSharedBackend && currentProvider) {
        const nextDescriptors = resolveProviderOptionDescriptors({
          capabilities: currentModelOption?.capabilities,
          selections: providerOptions,
        });
        const nextLabel = providerOptionsConfigurationLabel(nextDescriptors);
        const confirmation = buildSharedModelUpdateConfirmation({
          providerLabel: providerDisplayLabel(currentProvider),
          nextModelLabel: currentModelOption?.label ?? currentModelSelection.model,
          nextSelection,
          optionChangeSummary: `configuration to ${nextLabel}`,
          threadModelPolicies: policySettings.threadModelPolicies,
        });
        Alert.alert(confirmation.title, confirmation.message, [
          { text: "Cancel", style: "cancel" },
          {
            text: "Update shared setting",
            onPress: () => {
              void setSharedBackendInstanceModel({
                environmentId,
                input: {
                  instanceId: currentProvider.instanceId,
                  modelSelection: nextSelection,
                },
              }).then((result) => {
                if (result._tag === "Success") {
                  onUpdateModelSelection(nextSelection);
                }
              });
            },
          },
        ]);
        return;
      }
      onUpdateModelSelection(nextSelection);
      return;
    }
    if (event.startsWith("options:runtime:")) {
      const runtimeMode = event.slice("options:runtime:".length) as RuntimeMode;
      onUpdateRuntimeMode(runtimeMode);
      return;
    }
    if (event.startsWith("options:interaction:")) {
      const interactionMode = event.slice("options:interaction:".length) as ProviderInteractionMode;
      onUpdateInteractionMode(interactionMode);
    }
  }

  return {
    selectedModelBlocked,
    sharedBackendPolicyConflict,
    currentModelSelection,
    currentModelOption,
    modelPillBadge,
    configurationLabel,
    modelMenuActions,
    optionsMenuActions,
    handleModelMenuAction,
    handleOptionsMenuAction,
  };
}
