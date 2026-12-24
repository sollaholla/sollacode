import { connectionStatusText } from "@t3tools/client-runtime/connection";
import { canCreateProjectInEnvironment } from "@t3tools/client-runtime/operations/projects";
import type { EnvironmentId } from "@t3tools/contracts";
import { FolderPlusIcon, ServerIcon } from "lucide-react";

import type { EnvironmentPresentation } from "../../state/environments";
import { resolveEnvironmentOptionLabel } from "../BranchToolbar.logic";
import {
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
  type CommandPaletteView,
  ITEM_ICON_CLASS,
} from "../CommandPalette.logic";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  type AddProjectEnvironmentOption,
  type AddProjectRemoteSource,
  type AddProjectRemoteSourceReadiness,
  remoteProjectSourceIcon,
  remoteProjectSourceLabel,
  remoteProjectSourcePathHint,
  sortAddProjectProviderSources,
} from "./addProjectRemote";

export function buildAddProjectEnvironmentOptions(
  environments: ReadonlyArray<EnvironmentPresentation>,
): AddProjectEnvironmentOption[] {
  const options = environments.map((environment): AddProjectEnvironmentOption => {
    const isPrimary = environment.entry.target._tag === "PrimaryConnectionTarget";
    return {
      environmentId: environment.environmentId,
      label: resolveEnvironmentOptionLabel({
        isPrimary,
        environmentId: environment.environmentId,
        runtimeLabel: environment.label,
      }),
      isPrimary,
      isConnected: canCreateProjectInEnvironment(environment.connection.phase),
      status: connectionStatusText(environment.connection),
    };
  });

  options.sort((left, right) => {
    if (left.isPrimary !== right.isPrimary) {
      return left.isPrimary ? -1 : 1;
    }
    return left.label.localeCompare(right.label);
  });

  return options;
}

export function buildAddProjectEnvironmentItems(
  options: ReadonlyArray<AddProjectEnvironmentOption>,
  onSelectEnvironment: (environmentId: EnvironmentId) => void,
): CommandPaletteActionItem[] {
  return options.map((option) => ({
    kind: "action",
    value: `action:add-project:environment:${option.environmentId}`,
    searchTerms: [option.label, option.environmentId, option.isPrimary ? "this device" : ""],
    title: option.label,
    description: option.isConnected
      ? option.isPrimary
        ? "This device"
        : option.environmentId
      : option.status,
    disabled: !option.isConnected,
    icon: option.isPrimary ? (
      <FolderPlusIcon className={ITEM_ICON_CLASS} />
    ) : (
      <ServerIcon className={ITEM_ICON_CLASS} />
    ),
    keepOpen: true,
    run: async () => {
      onSelectEnvironment(option.environmentId);
    },
  }));
}

export function buildAddProjectSourceGroupsList(input: {
  readonly environmentId: EnvironmentId;
  readonly readinessBySource: AddProjectRemoteSourceReadiness;
  readonly startAddProjectBrowse: (environmentId: EnvironmentId) => Promise<void>;
  readonly startAddProjectClone: (
    environmentId: EnvironmentId,
    source: AddProjectRemoteSource,
  ) => void;
  readonly openSourceControlSettings: () => void;
}): CommandPaletteView["groups"] {
  const {
    environmentId,
    openSourceControlSettings,
    readinessBySource,
    startAddProjectBrowse,
    startAddProjectClone,
  } = input;

  const sourceItems: Array<CommandPaletteActionItem | CommandPaletteSubmenuItem> = [
    {
      kind: "action",
      value: `action:add-project:${environmentId}:local`,
      searchTerms: ["local", "folder", "directory", "browse"],
      title: "Local folder",
      description: "Browse a folder on disk",
      icon: <FolderPlusIcon className={ITEM_ICON_CLASS} />,
      keepOpen: true,
      run: async () => {
        await startAddProjectBrowse(environmentId);
      },
    },
  ];

  const orderedSources: ReadonlyArray<AddProjectRemoteSource> = [
    "url",
    ...sortAddProjectProviderSources(readinessBySource),
  ];

  for (const source of orderedSources) {
    const label = remoteProjectSourceLabel(source);
    const title = source === "url" ? "Git URL" : `${label} repository`;
    const description =
      source === "url"
        ? "Clone from a remote URL"
        : `Clone ${label} ${remoteProjectSourcePathHint(source)}`;
    const readiness = readinessBySource[source];
    const disabledHint = readiness.hint;

    const titleTrailingContent = readiness.ready ? undefined : (
      <span className="ml-auto">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="outline"
                size="xs"
                className="h-5 rounded-[.25rem] px-1.5 text-micro sm:h-5 sm:text-micro text-warning-foreground"
                onClick={() => {
                  openSourceControlSettings();
                }}
              >
                Setup Required
              </Button>
            }
          />
          <TooltipPopup align="end" side="left">
            {disabledHint ?? "Open Settings -> Source Control to configure this provider."}
          </TooltipPopup>
        </Tooltip>
      </span>
    );

    if (!readiness.ready) {
      sourceItems.push({
        kind: "action",
        value: `action:add-project:${environmentId}:${source}:not-ready`,
        searchTerms: ["clone", "remote", "repository", "repo", "git", label, "setup required"],
        title,
        description,
        disabled: true,
        icon: remoteProjectSourceIcon(source, ITEM_ICON_CLASS),
        ...(titleTrailingContent ? { titleTrailingContent } : {}),
        run: async () => {},
      });
      continue;
    }

    sourceItems.push({
      kind: "action",
      value: `action:add-project:${environmentId}:${source}`,
      searchTerms: ["clone", "remote", "repository", "repo", "git", label],
      title,
      description,
      icon: remoteProjectSourceIcon(source, ITEM_ICON_CLASS),
      ...(titleTrailingContent ? { titleTrailingContent } : {}),
      keepOpen: true,
      run: async () => {
        startAddProjectClone(environmentId, source);
      },
    });
  }

  return [{ value: `sources:${environmentId}`, label: "Sources", items: sourceItems }];
}
