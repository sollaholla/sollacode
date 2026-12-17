import { sharedProviderMenu } from "./sharedProviderMenu";
import { EnvironmentId } from "@t3tools/contracts";
import { useMemo } from "react";

import {
  applyProviderOptionMenuEvent,
  buildProviderOptionMenuActions,
  providerOptionsConfigurationLabel,
  resolveProviderOptionDescriptors,
} from "../../lib/providerOptions";
import { branchBadgeLabel, type useNewTaskFlow } from "./new-task-flow-provider";

type NewTaskFlowState = ReturnType<typeof useNewTaskFlow>;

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
}) {
  const { flow, isIncomingShareTransferPending } = input;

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

  const selected = flow.sharedDisplay?.selection ?? flow.selectedModel;
  const sharedDriver = flow.sharedDisplay?.driver;
  const modelMenuActions = useMemo(
    () =>
      flow.sharedDisplay
        ? sharedProviderMenu(flow.sharedDisplay)
        : flow.providerGroups.map((group) => ({
            id: `provider:${group.providerKey}`,
            title: group.providerLabel,
            subtitle: group.models.find(
              (model) =>
                selected &&
                model.selection.instanceId === selected.instanceId &&
                model.selection.model === selected.model,
            )?.label,
            subactions: group.models.map((option) => ({
              id: `model:${option.key}`,
              title: option.label,
              state:
                selected &&
                option.selection.instanceId === selected.instanceId &&
                option.selection.model === selected.model
                  ? ("on" as const)
                  : undefined,
            })),
          })),
    [flow.providerGroups, selected, flow.sharedDisplay],
  );

  const providerOptionDescriptors = useMemo(
    () =>
      resolveProviderOptionDescriptors({
        capabilities: flow.sharedDisplay?.selection
          ? undefined
          : flow.selectedModelOption?.capabilities,
        selections: flow.selectedModel?.options,
      }),
    [
      flow.selectedModel?.options,
      flow.selectedModelOption?.capabilities,
      flow.sharedDisplay?.selection,
    ],
  );

  const optionsMenuActions = useMemo(
    () => [
      ...buildProviderOptionMenuActions(providerOptionDescriptors),
      ...(flow.sharedDisplay
        ? []
        : [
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
          ]),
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
    [flow.interactionMode, flow.runtimeMode, providerOptionDescriptors, flow.sharedDisplay],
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
    [providerOptionDescriptors, flow.sharedDisplay],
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
    if (isIncomingShareTransferPending || !event.startsWith("model:")) {
      return;
    }
    const key = event.slice("model:".length);
    const model = flow.modelOptions.find((option) => option.key === key);
    if (model && model.providerDriver !== sharedDriver) flow.setSelectedModelKey(key);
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
    if (providerOptions && !flow.sharedDisplay?.selection) {
      flow.setSelectedModelOptions(providerOptions);
      return;
    }
    if (!flow.sharedDisplay && event.startsWith("options:runtime:")) {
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
    optionsMenuActions,
    selectedEnvironmentLabel,
    workspaceLabel,
    workspaceMenuActions,
  };
}
