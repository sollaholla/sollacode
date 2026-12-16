import { useAtomValue } from "@effect/atom-react";
import { selectModelWithHighEffort } from "@t3tools/client-runtime/state/model-selection";
import {
  isProviderSharedBackendSupported,
  isSharedBackendChatMode,
  resolveSharedBackendModelSelection,
} from "@t3tools/client-runtime/state/shared-backend-selectors";
import {
  EnvironmentId,
  type ModelSelection,
  type ServerProvider,
  type SharedBackendStatusSnapshot,
} from "@t3tools/contracts";
import { useMemo } from "react";
import { Alert } from "react-native";

import { providerDisplayLabel } from "../../lib/modelOptions";
import {
  applyProviderOptionMenuEvent,
  providerOptionsConfigurationLabel,
  resolveProviderOptionDescriptors,
} from "../../lib/providerOptions";
import { sharedBackendEnvironment } from "../../state/sharedBackend";
import { useAtomCommand } from "../../state/use-atom-command";
import { branchBadgeLabel, type useNewTaskFlow } from "./new-task-flow-provider";
import {
  buildComposerModelMenuActions,
  buildComposerProviderOptionMenuActions,
  buildSharedModelUpdateConfirmation,
  formatComposerModelPillBadge,
  parseComposerModelMenuEvent,
} from "./sharedBackendComposer";

type NewTaskFlowState = ReturnType<typeof useNewTaskFlow>;
const EMPTY_PROVIDERS: ReadonlyArray<ServerProvider> = [];

function formatWorkspaceLabel(input: {
  readonly workspaceMode: string;
  readonly currentBranchName: string | null;
  readonly selectedBranchName: string | null;
}): string {
  const branchName = input.selectedBranchName ?? input.currentBranchName;
  if (input.workspaceMode === "worktree") {
    return branchName ? `New worktree · ${branchName}` : "New worktree";
  }
  return branchName ? `Current · ${branchName}` : "Current checkout";
}

/**
 * Builds the model, configuration, environment, and workspace menu models and
 * action handlers for the new-task draft composer toolbar.
 */
export function useNewTaskDraftMenus(input: {
  readonly flow: NewTaskFlowState;
  readonly isIncomingShareTransferPending: boolean;
  readonly sharedBackendSnapshot?: SharedBackendStatusSnapshot | null;
}) {
  const { flow, isIncomingShareTransferPending } = input;
  const activeEnvironmentId =
    flow.selectedProject?.environmentId ?? flow.selectedEnvironmentId ?? null;
  const liveSharedBackendSnapshot = useAtomValue(
    sharedBackendEnvironment.statusValueAtom(activeEnvironmentId),
  );
  const sharedBackendSnapshot =
    input.sharedBackendSnapshot !== undefined
      ? input.sharedBackendSnapshot
      : liveSharedBackendSnapshot;
  const setSharedBackendInstanceModel = useAtomCommand(
    sharedBackendEnvironment.setSharedBackendInstanceModel,
  );

  const serverConfig = flow.selectedEnvironmentServerConfig;
  const settings = serverConfig?.settings ?? null;
  const providers = serverConfig?.providers ?? EMPTY_PROVIDERS;
  const sharedBackendMode = isSharedBackendChatMode(settings);
  const currentProvider = useMemo(
    () =>
      flow.selectedModel
        ? (providers.find((provider) => provider.instanceId === flow.selectedModel?.instanceId) ??
          null)
        : null,
    [flow.selectedModel, providers],
  );
  const currentProviderUsesSharedBackend =
    sharedBackendMode && isProviderSharedBackendSupported(currentProvider);

  const environmentMenuActions = useMemo(
    () =>
      flow.environments.map((environment) => ({
        id: `environment:${environment.environmentId}`,
        title: environment.environmentLabel,
        attributes: isIncomingShareTransferPending ? { disabled: true } : undefined,
        state:
          flow.selectedEnvironmentId === environment.environmentId ? ("on" as const) : undefined,
      })),
    [flow.environments, flow.selectedEnvironmentId, isIncomingShareTransferPending],
  );

  const modelMenuActions = useMemo(
    () =>
      buildComposerModelMenuActions({
        providerGroups: flow.providerGroups,
        providers,
        currentModelSelection: flow.selectedModel,
        settings,
        snapshot: sharedBackendSnapshot,
      }),
    [flow.providerGroups, flow.selectedModel, providers, settings, sharedBackendSnapshot],
  );

  const modelPillBadge = useMemo(
    () =>
      formatComposerModelPillBadge({
        settings,
        snapshot: sharedBackendSnapshot,
        provider: currentProvider,
      }),
    [currentProvider, settings, sharedBackendSnapshot],
  );

  const providerOptionDescriptors = useMemo(
    () =>
      resolveProviderOptionDescriptors({
        capabilities: flow.selectedModelOption?.capabilities,
        selections: flow.selectedModel?.options,
      }),
    [flow.selectedModel?.options, flow.selectedModelOption?.capabilities],
  );

  const optionsMenuActions = useMemo(
    () => [
      ...buildComposerProviderOptionMenuActions({
        descriptors: providerOptionDescriptors,
        settings,
        provider: currentProvider,
      }),
      {
        id: "options-runtime",
        title: "Runtime",
        subtitle:
          flow.runtimeMode === "approval-required"
            ? "Approve actions"
            : flow.runtimeMode === "auto-accept-edits"
              ? "Auto-accept edits"
              : flow.runtimeMode === "auto"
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
            state: flow.runtimeMode === value ? ("on" as const) : undefined,
          };
        }),
      },
      {
        id: "options-interaction",
        title: "Interaction",
        subtitle: flow.interactionMode === "plan" ? "Plan" : "Default",
        subactions: [
          { id: "options:interaction:default", title: "Default" },
          { id: "options:interaction:plan", title: "Plan" },
        ].map((option) => {
          const value = option.id.replace("options:interaction:", "");
          return {
            id: option.id,
            title: option.title,
            state: flow.interactionMode === value ? ("on" as const) : undefined,
          };
        }),
      },
    ],
    [currentProvider, flow.interactionMode, flow.runtimeMode, providerOptionDescriptors, settings],
  );

  const workspaceMenuActions = useMemo(() => {
    const branchActions =
      flow.availableBranches.length === 0
        ? [
            {
              id: "workspace:branch:none",
              title: flow.branchesLoading ? "Loading branches…" : "No branches available",
              attributes: { disabled: true },
            },
          ]
        : flow.availableBranches.slice(0, 12).map((branch) => {
            const badge = branchBadgeLabel({
              branch,
              project: flow.selectedProject,
            });

            return {
              id: `workspace:branch:${branch.name}`,
              title: branch.name,
              subtitle: badge ? badge.toUpperCase() : undefined,
              state: flow.selectedBranchName === branch.name ? ("on" as const) : undefined,
            };
          });

    return [
      {
        id: "workspace:mode",
        title: "Mode",
        subtitle: flow.workspaceMode === "local" ? "Current checkout" : "New worktree",
        subactions: (["local", "worktree"] as const).map((value) => ({
          id: `workspace:mode:${value}`,
          title: value === "local" ? "Current checkout" : "New worktree",
          state: flow.workspaceMode === value ? ("on" as const) : undefined,
        })),
      },
      {
        id: "workspace:branch",
        title: "Branch",
        subtitle: flow.selectedBranchName ?? "Choose branch",
        subactions: branchActions,
      },
      ...(flow.workspaceMode === "worktree"
        ? [
            {
              id: "workspace:start-from-origin",
              title: "Start from origin",
              subtitle: "Base the worktree on the latest origin branch",
              image: "arrow.triangle.pull",
              state: flow.startFromOrigin ? ("on" as const) : undefined,
            },
          ]
        : []),
    ];
  }, [
    flow.availableBranches,
    flow.branchesLoading,
    flow.selectedBranchName,
    flow.selectedProject,
    flow.startFromOrigin,
    flow.workspaceMode,
  ]);

  const selectedEnvironmentLabel =
    flow.environments.find(
      (environment) => environment.environmentId === flow.selectedEnvironmentId,
    )?.environmentLabel ?? "Environment";
  const currentBranchName =
    flow.availableBranches.find((branch) => branch.current)?.name ??
    flow.availableBranches.find((branch) => branch.isDefault)?.name ??
    null;
  const configurationLabel = useMemo(
    () => providerOptionsConfigurationLabel(providerOptionDescriptors),
    [providerOptionDescriptors],
  );
  const workspaceLabel = useMemo(
    () =>
      formatWorkspaceLabel({
        currentBranchName,
        selectedBranchName: flow.selectedBranchName,
        workspaceMode: flow.workspaceMode,
      }),
    [currentBranchName, flow.selectedBranchName, flow.workspaceMode],
  );

  function handleModelMenuAction(event: string) {
    if (isIncomingShareTransferPending) {
      return;
    }
    const parsed = parseComposerModelMenuEvent(event);
    if (!parsed) {
      return;
    }
    if (parsed.kind === "switch-shared-provider") {
      const sharedSelection = resolveSharedBackendModelSelection(
        settings,
        providers,
        parsed.instanceId,
      );
      if (sharedSelection) {
        flow.setSelectedModelSelection(sharedSelection);
      }
      return;
    }
    if (parsed.kind === "change-shared-model") {
      if (!activeEnvironmentId) {
        return;
      }
      const option = flow.modelOptions.find((candidate) => candidate.key === parsed.modelKey);
      if (!option) {
        return;
      }
      const existingShared = resolveSharedBackendModelSelection(
        settings,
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
        threadModelPolicies: settings?.threadModelPolicies,
      });
      Alert.alert(confirmation.title, confirmation.message, [
        { text: "Cancel", style: "cancel" },
        {
          text: "Update shared model",
          onPress: () => {
            void setSharedBackendInstanceModel({
              environmentId: activeEnvironmentId,
              input: {
                instanceId: option.selection.instanceId,
                modelSelection: nextSharedSelection,
              },
            }).then((result) => {
              if (result._tag === "Success") {
                flow.setSelectedModelSelection(nextSharedSelection);
              }
            });
          },
        },
      ]);
      return;
    }
    if (parsed.kind === "select-model") {
      flow.setSelectedModelKey(parsed.modelKey);
    }
  }

  function handleEnvironmentMenuAction(event: string) {
    if (isIncomingShareTransferPending || !event.startsWith("environment:")) {
      return;
    }
    flow.selectEnvironment(EnvironmentId.make(event.slice("environment:".length)));
  }

  function handleOptionsMenuAction(event: string) {
    if (isIncomingShareTransferPending) {
      return;
    }
    const providerOptions = applyProviderOptionMenuEvent(providerOptionDescriptors, event);
    if (providerOptions) {
      if (
        currentProviderUsesSharedBackend &&
        currentProvider &&
        flow.selectedModel &&
        activeEnvironmentId
      ) {
        const nextSelection: ModelSelection = {
          ...flow.selectedModel,
          options: providerOptions,
        };
        const nextDescriptors = resolveProviderOptionDescriptors({
          capabilities: flow.selectedModelOption?.capabilities,
          selections: providerOptions,
        });
        const nextLabel = providerOptionsConfigurationLabel(nextDescriptors);
        const confirmation = buildSharedModelUpdateConfirmation({
          providerLabel: providerDisplayLabel(currentProvider),
          nextModelLabel: flow.selectedModelOption?.label ?? flow.selectedModel.model,
          nextSelection,
          optionChangeSummary: `configuration to ${nextLabel}`,
          threadModelPolicies: settings?.threadModelPolicies,
        });
        Alert.alert(confirmation.title, confirmation.message, [
          { text: "Cancel", style: "cancel" },
          {
            text: "Update shared setting",
            onPress: () => {
              void setSharedBackendInstanceModel({
                environmentId: activeEnvironmentId,
                input: {
                  instanceId: currentProvider.instanceId,
                  modelSelection: nextSelection,
                },
              }).then((result) => {
                if (result._tag === "Success") {
                  flow.setSelectedModelOptions(providerOptions);
                }
              });
            },
          },
        ]);
        return;
      }
      flow.setSelectedModelOptions(providerOptions);
      return;
    }
    if (event.startsWith("options:runtime:")) {
      flow.setRuntimeMode(
        event.slice("options:runtime:".length) as Parameters<typeof flow.setRuntimeMode>[0],
      );
      return;
    }
    if (event.startsWith("options:interaction:")) {
      flow.setInteractionMode(
        event.slice("options:interaction:".length) as Parameters<typeof flow.setInteractionMode>[0],
      );
    }
  }

  function handleWorkspaceMenuAction(event: string) {
    if (isIncomingShareTransferPending) {
      return;
    }
    if (event.startsWith("workspace:mode:")) {
      flow.setWorkspaceMode(
        event.slice("workspace:mode:".length) as Parameters<typeof flow.setWorkspaceMode>[0],
      );
      return;
    }
    if (event === "workspace:start-from-origin") {
      flow.setStartFromOrigin(!flow.startFromOrigin);
      return;
    }
    if (event.startsWith("workspace:branch:")) {
      const branchName = event.slice("workspace:branch:".length);
      const branch = flow.availableBranches.find((candidate) => candidate.name === branchName);
      if (branch) {
        flow.selectBranch(branch);
      }
    }
  }

  return {
    configurationLabel,
    environmentMenuActions,
    handleEnvironmentMenuAction,
    handleModelMenuAction,
    handleOptionsMenuAction,
    handleWorkspaceMenuAction,
    modelMenuActions,
    modelPillBadge,
    optionsMenuActions,
    selectedEnvironmentLabel,
    workspaceLabel,
    workspaceMenuActions,
  };
}
