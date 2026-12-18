import type { SharedProviderDisplay } from "@t3tools/client-runtime/state/provider-capacity";
import { sharedProviderMenu } from "./sharedProviderMenu";
import type { MenuAction } from "@react-native-menu/menu";
import { selectModelWithHighEffort } from "@t3tools/client-runtime/state/model-selection";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type {
  EnvironmentId,
  ModelSelection,
  OrchestrationThreadShell,
  ProviderInteractionMode,
  RuntimeMode,
  ServerConfig as T3ServerConfig,
  ServerSettings,
} from "@t3tools/contracts";
import {
  modelAccessPoliciesAllow,
  threadModelPolicyChain,
} from "@t3tools/shared/modelAccessPolicy";
import { useCallback, useMemo } from "react";

import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import {
  applyProviderOptionMenuEvent,
  buildProviderOptionMenuActions,
  providerOptionsConfigurationLabel,
  resolveProviderOptionDescriptors,
} from "../../lib/providerOptions";

export function useThreadComposerMenus(input: {
  readonly environmentId: EnvironmentId;
  readonly selectedThread: OrchestrationThreadShell;
  readonly serverConfig: T3ServerConfig | null;
  readonly policySettings: ServerSettings;
  readonly shared: SharedProviderDisplay;
  readonly policyThreads: ReadonlyArray<EnvironmentThreadShell>;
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
    policySettings,
    shared,
    policyThreads,
    selectedThread,
    serverConfig,
  } = input;

  const sharedSelection = shared?.selection;
  const currentModelSelection = sharedSelection ?? selectedThread.modelSelection;
  const currentRuntimeMode = selectedThread.runtimeMode;
  const currentInteractionMode = selectedThread.interactionMode ?? "default";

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
  const sharedDriver = shared?.driver;
  const providerOptionDescriptors = useMemo(
    () =>
      resolveProviderOptionDescriptors({
        capabilities: sharedSelection ? undefined : currentModelOption?.capabilities,
        selections: currentModelSelection.options,
      }),
    [currentModelOption?.capabilities, currentModelSelection.options, sharedSelection],
  );
  const configurationLabel = useMemo(
    () => providerOptionsConfigurationLabel(providerOptionDescriptors),
    [providerOptionDescriptors, shared],
  );
  const modelMenuActions = useMemo<MenuAction[]>(
    () =>
      shared
        ? sharedProviderMenu(shared, isModelAllowed)
        : providerGroups.map((group) => ({
            id: `provider:${group.providerKey}`,
            title: group.providerLabel,
            subtitle: group.models.find(
              (model) =>
                model.selection.instanceId === currentModelSelection.instanceId &&
                model.selection.model === currentModelSelection.model,
            )?.label,
            subactions: group.models.map((option) => ({
              id: `model:${option.key}`,
              title: option.label,
              attributes: {
                disabled: !isModelAllowed(option.selection),
              },
              state:
                option.selection.instanceId === currentModelSelection.instanceId &&
                option.selection.model === currentModelSelection.model
                  ? ("on" as const)
                  : undefined,
            })),
          })),
    [providerGroups, currentModelSelection, isModelAllowed, shared],
  );

  // ── Options menu ─────────────────────────────────────────
  const optionsMenuActions = useMemo<MenuAction[]>(
    () => [
      ...buildProviderOptionMenuActions(providerOptionDescriptors),
      ...(shared
        ? []
        : [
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
          ]),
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
    [currentInteractionMode, currentRuntimeMode, providerOptionDescriptors, shared],
  );

  // ── Menu handlers ────────────────────────────────────────
  function handleModelMenuAction(event: string) {
    if (event === "model-restrictions") {
      onOpenModelPolicy();
      return;
    }
    if (!event.startsWith("model:")) {
      return;
    }
    const modelKey = event.slice("model:".length);
    const option = modelOptions.find((o) => o.key === modelKey);
    if (option && option.providerDriver !== sharedDriver && isModelAllowed(option.selection)) {
      onUpdateModelSelection(
        selectModelWithHighEffort(
          selectedThread.modelSelection,
          option.selection,
          option.capabilities,
        ),
      );
    }
  }

  function handleOptionsMenuAction(event: string) {
    const providerOptions = applyProviderOptionMenuEvent(providerOptionDescriptors, event);
    if (providerOptions && !sharedSelection) {
      onUpdateModelSelection({
        ...currentModelSelection,
        options: providerOptions,
      });
      return;
    }
    if (!shared && event.startsWith("options:runtime:")) {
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
    currentModelOption,
    configurationLabel,
    modelMenuActions,
    optionsMenuActions,
    handleModelMenuAction,
    handleOptionsMenuAction,
  };
}
