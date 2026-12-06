import { canCreateProjectInEnvironment } from "@t3tools/client-runtime/operations/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { resolveRemoteProjectDisplayPresentation } from "@t3tools/shared/sensitiveTextRedaction";
import { useCallback, useMemo, useState, type ReactNode } from "react";

import {
  isExplicitRelativeProjectPath,
  isUnsupportedWindowsProjectPath,
  resolveProjectPathForDispatch,
} from "../../lib/projectPaths";
import type { EnvironmentPresentation } from "../../state/environments";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import {
  ADDON_ICON_CLASS,
  type CommandPaletteView,
  ITEM_ICON_CLASS,
} from "../CommandPalette.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  type AddProjectCloneFlow,
  type AddProjectRemoteSource,
  errorMessage,
  remoteProjectSourceIcon,
  remoteProjectSourceProvider,
} from "./addProjectRemote";

export interface RemoteProjectContextDisplay {
  readonly title: string;
  readonly redactTitle: boolean;
  readonly description: string;
  readonly redactDescription: boolean;
  readonly icon: ReactNode;
}

export interface UseCommandPaletteAddProjectCloneOptions {
  readonly query: string;
  readonly setQuery: (nextQuery: string) => void;
  readonly setHighlightedItemValue: (value: string | null) => void;
  readonly incrementBrowseGeneration: () => void;
  readonly pushPaletteView: (view: CommandPaletteView) => void;
  readonly browseEnvironment: EnvironmentPresentation | null;
  readonly browseEnvironmentPlatform: string;
  readonly currentProjectCwdForBrowse: string | null;
  readonly canBrowseEnvironmentCreateProject: boolean;
  readonly addProjectCloneFlow: AddProjectCloneFlow | null;
  readonly setAddProjectCloneFlow: (flow: AddProjectCloneFlow | null) => void;
  readonly setAddProjectEnvironmentId: (environmentId: EnvironmentId | null) => void;
  readonly getAddProjectInitialQueryForEnvironment: (environmentId: EnvironmentId | null) => string;
  readonly handleAddProject: (rawCwd: string) => Promise<void>;
}

export function useCommandPaletteAddProjectClone({
  query,
  setQuery,
  setHighlightedItemValue,
  incrementBrowseGeneration,
  pushPaletteView,
  browseEnvironment,
  browseEnvironmentPlatform,
  currentProjectCwdForBrowse,
  canBrowseEnvironmentCreateProject,
  addProjectCloneFlow,
  setAddProjectCloneFlow,
  setAddProjectEnvironmentId,
  getAddProjectInitialQueryForEnvironment,
  handleAddProject,
}: UseCommandPaletteAddProjectCloneOptions) {
  const lookupRepository = useAtomQueryRunner(sourceControlEnvironment.repository, {
    reportFailure: false,
  });
  const cloneRepository = useAtomCommand(sourceControlEnvironment.cloneRepository, {
    reportFailure: false,
  });

  const [isRemoteProjectLookingUp, setIsRemoteProjectLookingUp] = useState(false);
  const [isRemoteProjectCloning, setIsRemoteProjectCloning] = useState(false);

  const startAddProjectClone = useCallback(
    (environmentId: EnvironmentId, source: AddProjectRemoteSource): void => {
      setAddProjectEnvironmentId(environmentId);
      setAddProjectCloneFlow({ step: "repository", environmentId, source });
      pushPaletteView({
        addonIcon: remoteProjectSourceIcon(source, ADDON_ICON_CLASS),
        groups: [],
        initialQuery: "",
      });
    },
    [pushPaletteView, setAddProjectCloneFlow, setAddProjectEnvironmentId],
  );

  async function submitAddProjectCloneFlow(destinationPathInput?: string): Promise<void> {
    if (!addProjectCloneFlow) {
      return;
    }
    if (!canCreateProjectInEnvironment(browseEnvironment?.connection.phase)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Environment unavailable",
          description: `${browseEnvironment?.label ?? "The selected environment"} is not connected.`,
        }),
      );
      return;
    }

    if (addProjectCloneFlow.step === "repository") {
      const rawRepository = query.trim();
      if (rawRepository.length === 0 || isRemoteProjectLookingUp) {
        return;
      }

      const provider = remoteProjectSourceProvider(addProjectCloneFlow.source);
      if (!provider) {
        const destinationPath = getAddProjectInitialQueryForEnvironment(
          addProjectCloneFlow.environmentId,
        );
        setAddProjectCloneFlow({
          step: "confirm",
          environmentId: addProjectCloneFlow.environmentId,
          source: addProjectCloneFlow.source,
          repositoryInput: rawRepository,
          repository: null,
          remoteUrl: rawRepository,
        });
        setHighlightedItemValue(null);
        setQuery(destinationPath);
        incrementBrowseGeneration();
        return;
      }

      setIsRemoteProjectLookingUp(true);
      const lookupResult = await lookupRepository({
        environmentId: addProjectCloneFlow.environmentId,
        input: {
          provider,
          repository: rawRepository,
        },
      });
      setIsRemoteProjectLookingUp(false);
      if (lookupResult._tag === "Failure") {
        if (!isAtomCommandInterrupted(lookupResult)) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Repository lookup failed",
              description: errorMessage(squashAtomCommandFailure(lookupResult)),
            }),
          );
        }
        return;
      }
      const repository = lookupResult.value;
      const destinationPath = getAddProjectInitialQueryForEnvironment(
        addProjectCloneFlow.environmentId,
      );
      setAddProjectCloneFlow({
        step: "confirm",
        environmentId: addProjectCloneFlow.environmentId,
        source: addProjectCloneFlow.source,
        repositoryInput: rawRepository,
        repository,
        remoteUrl: repository.sshUrl,
      });
      setHighlightedItemValue(null);
      setQuery(destinationPath);
      incrementBrowseGeneration();
      return;
    }

    const rawDestination = (destinationPathInput ?? query).trim();
    if (rawDestination.length === 0 || isRemoteProjectCloning) {
      return;
    }

    if (isUnsupportedWindowsProjectPath(rawDestination, browseEnvironmentPlatform)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Clone failed",
          description: "Windows-style paths are only supported on Windows.",
        }),
      );
      return;
    }

    if (isExplicitRelativeProjectPath(rawDestination) && !currentProjectCwdForBrowse) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Clone failed",
          description: "Relative paths require an active project.",
        }),
      );
      return;
    }

    const destinationPath = resolveProjectPathForDispatch(
      rawDestination,
      currentProjectCwdForBrowse,
    );
    if (destinationPath.length === 0) {
      return;
    }

    setIsRemoteProjectCloning(true);
    const cloneResult = await cloneRepository({
      environmentId: addProjectCloneFlow.environmentId,
      input: {
        remoteUrl: addProjectCloneFlow.remoteUrl,
        destinationPath,
      },
    });
    setIsRemoteProjectCloning(false);
    if (cloneResult._tag === "Failure") {
      if (!isAtomCommandInterrupted(cloneResult)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Clone failed",
            description: errorMessage(squashAtomCommandFailure(cloneResult)),
          }),
        );
      }
      return;
    }
    await handleAddProject(cloneResult.value.cwd);
  }

  const remoteProjectContext = useMemo<RemoteProjectContextDisplay | null>(() => {
    if (addProjectCloneFlow?.step !== "confirm") {
      return null;
    }

    const display = resolveRemoteProjectDisplayPresentation({
      title: addProjectCloneFlow.repository?.nameWithOwner ?? addProjectCloneFlow.repositoryInput,
      remoteUrl: addProjectCloneFlow.repository?.url ?? addProjectCloneFlow.remoteUrl,
    });
    return {
      title: display.title,
      redactTitle: display.redactTitle,
      description: display.remoteUrl,
      redactDescription: display.redactRemoteUrl,
      icon: remoteProjectSourceIcon(addProjectCloneFlow.source, ITEM_ICON_CLASS),
    };
  }, [addProjectCloneFlow]);

  const isCloneDestinationStep = addProjectCloneFlow?.step === "confirm";
  const remoteProjectButtonLabel = addProjectCloneFlow
    ? addProjectCloneFlow.source === "url"
      ? "Continue"
      : "Lookup"
    : null;
  const isRemoteProjectPending = isRemoteProjectLookingUp || isRemoteProjectCloning;
  const canSubmitRemoteProjectFlow =
    addProjectCloneFlow?.step === "repository" &&
    query.trim().length > 0 &&
    canBrowseEnvironmentCreateProject &&
    !isRemoteProjectPending;

  return {
    startAddProjectClone,
    submitAddProjectCloneFlow,
    remoteProjectContext,
    isCloneDestinationStep,
    remoteProjectButtonLabel,
    isRemoteProjectPending,
    canSubmitRemoteProjectFlow,
  };
}
