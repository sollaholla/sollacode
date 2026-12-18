import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { canCreateProjectInEnvironment } from "@t3tools/client-runtime/operations/projects";
import {
  canPreloadBrowsePath,
  type createBrowseNavigationCoordinator,
  filterFilesystemBrowseEntries,
  getFilesystemBrowsePath,
} from "@t3tools/client-runtime/state/filesystem";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type {
  EnvironmentId,
  ScopedProjectRef,
  ServerProvider,
  SidebarThreadSortOrder,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { CornerLeftUpIcon, FolderIcon, FolderPlusIcon } from "lucide-react";
import { useCallback, useMemo, useState } from "react";

import {
  desktopLocalBackendId,
  isDesktopLocalConnectionTarget,
} from "../../connection/desktopLocal";
import { useDesktopLocalBootstraps } from "../../connection/useDesktopLocalBootstraps";
import {
  appendBrowsePathSegment,
  ensureBrowseDirectoryPath,
  findProjectByPath,
  getBrowseDirectoryPath,
  hasTrailingPathSeparator,
  inferProjectTitleFromPath,
  isExplicitRelativeProjectPath,
  isUnsupportedWindowsProjectPath,
  resolveProjectPathForDispatch,
} from "../../lib/projectPaths";
import { getLatestThreadForProject } from "../../lib/threadSort";
import { newProjectId } from "../../lib/utils";
import { resolveDefaultProviderModelSelection } from "../../providerInstances";
import type { EnvironmentPresentation } from "../../state/environments";
import { filesystemEnvironment } from "../../state/filesystem";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  ADDON_ICON_CLASS,
  buildBrowseGroups,
  type CommandPaletteView,
  ITEM_ICON_CLASS,
} from "../CommandPalette.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  buildAddProjectEnvironmentItems,
  buildAddProjectEnvironmentOptions,
  buildAddProjectSourceGroupsList,
} from "./addProjectPaletteGroups";
import {
  type AddProjectCloneFlow,
  type AddProjectEnvironmentOption,
  type AddProjectRemoteSourceReadiness,
  EMPTY_BROWSE_ENTRIES,
  buildAddProjectRemoteSourceReadiness,
  getEnvironmentBrowsePlatform,
} from "./addProjectRemote";
import {
  type RemoteProjectContextDisplay,
  useCommandPaletteAddProjectClone,
} from "./useCommandPaletteAddProjectClone";
import { useCommandPaletteFileManagerPicker } from "./useCommandPaletteFileManagerPicker";

export type { RemoteProjectContextDisplay };

export type BrowseNavigationCoordinator = ReturnType<typeof createBrowseNavigationCoordinator>;

export interface UseCommandPaletteAddProjectOptions {
  readonly query: string;
  readonly setQuery: (nextQuery: string) => void;
  readonly highlightedItemValue: string | null;
  readonly setHighlightedItemValue: (value: string | null) => void;
  readonly pushPaletteView: (view: CommandPaletteView) => void;
  readonly setOpen: (open: boolean) => void;
  readonly browseNavigation: BrowseNavigationCoordinator;
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly sidebarThreadSortOrder: SidebarThreadSortOrder;
  readonly currentProjectEnvironmentId: EnvironmentId | null;
  readonly currentProjectCwd: string | null;
  readonly handleNewThread: (projectRef: ScopedProjectRef) => Promise<void>;
}

export interface UseCommandPaletteAddProjectResult {
  readonly browseGeneration: number;
  readonly addProjectEnvironmentId: EnvironmentId | null;
  readonly addProjectCloneFlow: AddProjectCloneFlow | null;
  readonly defaultAddProjectEnvironmentId: EnvironmentId | null;
  readonly wslAddProjectEnvironmentOption: AddProjectEnvironmentOption | null;
  readonly isBrowsing: boolean;
  readonly isRemoteProjectCloneFlow: boolean;
  readonly relativePathNeedsActiveProject: boolean;
  readonly browseGroups: CommandPaletteView["groups"];
  readonly cloneDestinationBrowseGroups: CommandPaletteView["groups"];
  readonly remoteProjectContext: RemoteProjectContextDisplay | null;
  readonly resolvedAddProjectPath: string;
  readonly hasHighlightedBrowseItem: boolean;
  readonly canSubmitBrowsePath: boolean;
  readonly willCreateProjectPath: boolean;
  readonly isCloneDestinationStep: boolean;
  readonly submitActionLabel: string;
  readonly remoteProjectButtonLabel: string | null;
  readonly isRemoteProjectPending: boolean;
  readonly canSubmitRemoteProjectFlow: boolean;
  readonly canBrowseEnvironmentCreateProject: boolean;
  readonly fileManagerName: string;
  readonly canOpenProjectFromFileManager: boolean;
  readonly isPickingProjectFolder: boolean;
  readonly resetCloneFlow: () => void;
  readonly resetEnvironmentId: () => void;
  readonly resolveSourceSelectionGroups: (
    currentView: CommandPaletteView | null,
  ) => CommandPaletteView["groups"] | null;
  readonly startAddProjectBrowse: (environmentId: EnvironmentId) => Promise<void>;
  readonly openAddProjectFlow: () => void;
  readonly handleAddProject: (rawCwd: string) => Promise<void>;
  readonly submitAddProjectCloneFlow: (destinationPathInput?: string) => Promise<void>;
  readonly handleOpenProjectFromFileManager: () => Promise<void>;
}

export function useCommandPaletteAddProject({
  query,
  setQuery,
  highlightedItemValue,
  setHighlightedItemValue,
  pushPaletteView,
  setOpen,
  browseNavigation,
  environments,
  primaryEnvironmentId,
  projects,
  threads,
  providers,
  sidebarThreadSortOrder,
  currentProjectEnvironmentId,
  currentProjectCwd,
  handleNewThread,
}: UseCommandPaletteAddProjectOptions): UseCommandPaletteAddProjectResult {
  const navigate = useNavigate();
  const desktopLocalBootstraps = useDesktopLocalBootstraps();
  const createProject = useAtomCommand(projectEnvironment.create, {
    reportFailure: false,
  });
  const loadBrowsePath = useAtomQueryRunner(filesystemEnvironment.browse, {
    reportFailure: false,
    reportDefect: false,
  });

  const [browseGeneration, setBrowseGeneration] = useState(0);
  const [addProjectEnvironmentId, setAddProjectEnvironmentId] = useState<EnvironmentId | null>(
    null,
  );
  const [addProjectCloneFlow, setAddProjectCloneFlow] = useState<AddProjectCloneFlow | null>(null);

  const incrementBrowseGeneration = useCallback(() => {
    setBrowseGeneration((generation) => generation + 1);
  }, []);

  const addProjectEnvironmentOptions = useMemo(
    () => buildAddProjectEnvironmentOptions(environments),
    [environments],
  );

  const defaultAddProjectEnvironmentId =
    addProjectEnvironmentOptions.find((option) => option.isConnected)?.environmentId ?? null;

  const wslAddProjectEnvironmentOption = useMemo(
    () =>
      addProjectEnvironmentOptions.find((option) => {
        if (!option.isConnected) {
          return false;
        }
        const environment = environments.find(
          (candidate) => candidate.environmentId === option.environmentId,
        );
        return environment
          ? desktopLocalBackendId(environment.entry.target)?.startsWith("wsl:") === true
          : false;
      }) ?? null,
    [addProjectEnvironmentOptions, environments],
  );

  const browseEnvironmentId = addProjectEnvironmentId ?? defaultAddProjectEnvironmentId;
  const browseEnvironment =
    environments.find((environment) => environment.environmentId === browseEnvironmentId) ?? null;
  // A desktop-local secondary backend (today: the WSL backend). The picker is
  // available against these too — the desktop dispatches pickFolder into the
  // backend's filesystem when routed by its instance id.
  const browseEnvironmentIsDesktopLocal =
    browseEnvironment !== null && isDesktopLocalConnectionTarget(browseEnvironment.entry.target);
  // Map the browsed desktop-local env to its desktop pool instance id (e.g.
  // "wsl:ubuntu"). The catalog environmentId is descriptor-derived and won't
  // route on the desktop side; pickFolder only recognizes the pool id, which
  // the bootstrap list exposes. Match on backend URL, exactly as Sidebar's
  // LocalSecondaryStatus does (environment.displayUrl === bootstrap.httpBaseUrl).
  const browseDesktopInstanceId = useMemo(() => {
    if (!browseEnvironmentIsDesktopLocal || browseEnvironment === null) {
      return null;
    }
    const displayUrl = browseEnvironment.displayUrl;
    if (displayUrl === null) {
      return null;
    }
    return (
      desktopLocalBootstraps.find((bootstrap) => bootstrap.httpBaseUrl === displayUrl)?.id ?? null
    );
  }, [browseEnvironment, browseEnvironmentIsDesktopLocal, desktopLocalBootstraps]);

  const sourceControlDiscovery = useEnvironmentQuery(
    browseEnvironmentId === null
      ? null
      : sourceControlEnvironment.discovery({
          environmentId: browseEnvironmentId,
          input: {},
        }),
  );
  const browseEnvironmentPlatform = getEnvironmentBrowsePlatform(
    browseEnvironment?.serverConfig?.environment.platform.os,
  );
  const isRemoteProjectCloneFlow = addProjectCloneFlow !== null;
  const isRemoteProjectRepositoryStep = addProjectCloneFlow?.step === "repository";
  const browsePath = useMemo(
    () => getFilesystemBrowsePath(query, browseEnvironmentPlatform, !isRemoteProjectRepositoryStep),
    [browseEnvironmentPlatform, isRemoteProjectRepositoryStep, query],
  );
  const isBrowsing = browsePath.isBrowsing;
  const browseDirectoryPath = browsePath.directoryPath;

  const getAddProjectInitialQueryForEnvironment = useCallback(
    (environmentId: EnvironmentId | null): string => {
      const environment = environments.find(
        (candidate) => candidate.environmentId === environmentId,
      );
      const environmentSettings = environment?.serverConfig?.settings ?? null;
      const baseDirectory = environmentSettings?.addProjectBaseDirectory?.trim() ?? "";
      if (baseDirectory.length === 0) {
        return "~/";
      }
      return ensureBrowseDirectoryPath(baseDirectory);
    },
    [environments],
  );

  const currentProjectCwdForBrowse =
    browseEnvironmentId && currentProjectEnvironmentId === browseEnvironmentId
      ? currentProjectCwd
      : null;
  const getBrowseCwdForEnvironment = useCallback(
    (environmentId: EnvironmentId | null): string | null =>
      environmentId && currentProjectEnvironmentId === environmentId ? currentProjectCwd : null,
    [currentProjectCwd, currentProjectEnvironmentId],
  );
  const relativePathNeedsActiveProject =
    isExplicitRelativeProjectPath(query.trim()) && currentProjectCwdForBrowse === null;
  const browseQuery = useEnvironmentQuery(
    isBrowsing &&
      browsePath.directoryPath.length > 0 &&
      browseEnvironmentId !== null &&
      !relativePathNeedsActiveProject
      ? filesystemEnvironment.browse({
          environmentId: browseEnvironmentId,
          input: {
            partialPath: browsePath.directoryPath,
            ...(currentProjectCwdForBrowse ? { cwd: currentProjectCwdForBrowse } : {}),
          },
        })
      : null,
  );
  const browseResult = browseQuery.data;
  const isBrowsePending = browseQuery.isPending;
  const browseEntries = browseResult?.entries ?? EMPTY_BROWSE_ENTRIES;
  const { visibleEntries: visibleBrowseEntries, exactEntry: exactBrowseEntry } = useMemo(
    () => filterFilesystemBrowseEntries(browseEntries, browsePath.filterQuery),
    [browseEntries, browsePath.filterQuery],
  );

  const prefetchBrowsePath = useCallback(
    async (
      partialPath: string,
      environmentId: EnvironmentId | null = browseEnvironmentId,
      cwd: string | null = currentProjectCwdForBrowse,
    ): Promise<void> => {
      if (!environmentId) {
        return;
      }
      const environment = environments.find(
        (candidate) => candidate.environmentId === environmentId,
      );
      if (!canPreloadBrowsePath(environment?.connection.phase)) {
        return;
      }

      await loadBrowsePath({
        environmentId,
        input: {
          partialPath,
          ...(cwd ? { cwd } : {}),
        },
      });
    },
    [browseEnvironmentId, currentProjectCwdForBrowse, environments, loadBrowsePath],
  );

  const startAddProjectBrowse = useCallback(
    async (environmentId: EnvironmentId): Promise<void> => {
      const initialQuery = getAddProjectInitialQueryForEnvironment(environmentId);
      const initialBrowsePath = getBrowseDirectoryPath(initialQuery);
      const browseCwd = getBrowseCwdForEnvironment(environmentId);
      const view: CommandPaletteView = {
        addonIcon: <FolderPlusIcon className={ADDON_ICON_CLASS} />,
        groups: [],
        initialQuery,
      };

      await browseNavigation.run(
        () =>
          initialBrowsePath.length > 0
            ? prefetchBrowsePath(initialBrowsePath, environmentId, browseCwd)
            : Promise.resolve(),
        () => {
          setAddProjectEnvironmentId(environmentId);
          setAddProjectCloneFlow(null);
          pushPaletteView(view);
        },
      );
    },
    [
      browseNavigation,
      getAddProjectInitialQueryForEnvironment,
      getBrowseCwdForEnvironment,
      prefetchBrowsePath,
      pushPaletteView,
    ],
  );

  const openSourceControlSettings = useCallback(() => {
    setOpen(false);
    void navigate({ to: "/settings/source-control" });
  }, [navigate, setOpen]);

  const handleAddProjectForEnvironment = useCallback(
    async (input: {
      readonly environmentId: EnvironmentId;
      readonly rawCwd: string;
      readonly platform: string;
      readonly currentProjectCwd: string | null;
    }) => {
      const environment = environments.find(
        (candidate) => candidate.environmentId === input.environmentId,
      );
      if (!canCreateProjectInEnvironment(environment?.connection.phase)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Environment unavailable",
            description: `${environment?.label ?? "The selected environment"} is not connected.`,
          }),
        );
        return;
      }
      const rawCwd = input.rawCwd;

      if (isUnsupportedWindowsProjectPath(rawCwd.trim(), input.platform)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to add project",
            description: "Windows-style paths are only supported on Windows.",
          }),
        );
        return;
      }

      if (isExplicitRelativeProjectPath(rawCwd.trim()) && !input.currentProjectCwd) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to add project",
            description: "Relative paths require an active project.",
          }),
        );
        return;
      }

      const cwd = resolveProjectPathForDispatch(rawCwd, input.currentProjectCwd);
      if (cwd.length === 0) return;

      const existing = findProjectByPath(
        projects.filter((project) => project.environmentId === input.environmentId),
        cwd,
      );
      if (existing) {
        const latestThread = getLatestThreadForProject(
          threads.filter((thread) => thread.environmentId === existing.environmentId),
          existing.id,
          sidebarThreadSortOrder,
        );
        if (latestThread && latestThread.settledOverride !== "settled") {
          await navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(
              scopeThreadRef(latestThread.environmentId, latestThread.id),
            ),
          });
        } else {
          const navigationResult = await settlePromise(() =>
            handleNewThread(scopeProjectRef(existing.environmentId, existing.id)),
          );
          if (navigationResult._tag === "Failure") {
            const error = squashAtomCommandFailure(navigationResult);
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: "Failed to open project",
                description: error instanceof Error ? error.message : "An error occurred.",
              }),
            );
            return;
          }
        }
        setOpen(false);
        return;
      }

      const projectId = newProjectId();
      const targetEnvironmentProviders =
        environments.find((environment) => environment.environmentId === input.environmentId)
          ?.serverConfig?.providers ??
        (input.environmentId === primaryEnvironmentId ? providers : []);
      const createResult = await createProject({
        environmentId: input.environmentId,
        input: {
          projectId,
          title: inferProjectTitleFromPath(cwd),
          workspaceRoot: cwd,
          createWorkspaceRootIfMissing: true,
          defaultModelSelection: resolveDefaultProviderModelSelection(
            targetEnvironmentProviders,
            null,
          ),
        },
      });
      if (createResult._tag === "Failure") {
        if (!isAtomCommandInterrupted(createResult)) {
          const error = squashAtomCommandFailure(createResult);
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: "Failed to add project",
              description: error instanceof Error ? error.message : "An error occurred.",
            }),
          );
        }
        return;
      }

      const navigationResult = await settlePromise(() =>
        handleNewThread(scopeProjectRef(input.environmentId, projectId)),
      );
      if (navigationResult._tag === "Failure") {
        const error = squashAtomCommandFailure(navigationResult);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to add project",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
        return;
      }
      setOpen(false);
    },
    [
      handleNewThread,
      createProject,
      environments,
      navigate,
      primaryEnvironmentId,
      projects,
      providers,
      setOpen,
      sidebarThreadSortOrder,
      threads,
    ],
  );

  const handleAddProject = useCallback(
    async (rawCwd: string) => {
      if (!browseEnvironmentId) return;
      await handleAddProjectForEnvironment({
        environmentId: browseEnvironmentId,
        rawCwd,
        platform: browseEnvironmentPlatform,
        currentProjectCwd: currentProjectCwdForBrowse,
      });
    },
    [
      browseEnvironmentId,
      browseEnvironmentPlatform,
      currentProjectCwdForBrowse,
      handleAddProjectForEnvironment,
    ],
  );

  const canBrowseEnvironmentCreateProject = canCreateProjectInEnvironment(
    browseEnvironment?.connection.phase,
  );

  const {
    startAddProjectClone,
    submitAddProjectCloneFlow,
    remoteProjectContext,
    isCloneDestinationStep,
    remoteProjectButtonLabel,
    isRemoteProjectPending,
    canSubmitRemoteProjectFlow,
  } = useCommandPaletteAddProjectClone({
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
  });

  const buildAddProjectSourceGroups = useCallback(
    (
      environmentId: EnvironmentId,
      readinessBySource: AddProjectRemoteSourceReadiness,
    ): CommandPaletteView["groups"] =>
      buildAddProjectSourceGroupsList({
        environmentId,
        readinessBySource,
        startAddProjectBrowse,
        startAddProjectClone,
        openSourceControlSettings,
      }),
    [openSourceControlSettings, startAddProjectBrowse, startAddProjectClone],
  );

  const startAddProjectSourceSelection = useCallback(
    (environmentId: EnvironmentId): void => {
      const environment = environments.find(
        (candidate) => candidate.environmentId === environmentId,
      );
      if (!canCreateProjectInEnvironment(environment?.connection.phase)) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Environment unavailable",
            description: `${environment?.label ?? "The selected environment"} is not connected.`,
          }),
        );
        return;
      }
      setAddProjectEnvironmentId(environmentId);
      setAddProjectCloneFlow(null);
      pushPaletteView({
        addonIcon: <FolderPlusIcon className={ADDON_ICON_CLASS} />,
        groups: buildAddProjectSourceGroups(
          environmentId,
          buildAddProjectRemoteSourceReadiness(
            browseEnvironmentId === environmentId ? sourceControlDiscovery.data : null,
          ),
        ),
      });
    },
    [
      browseEnvironmentId,
      buildAddProjectSourceGroups,
      environments,
      pushPaletteView,
      sourceControlDiscovery.data,
    ],
  );

  const addProjectEnvironmentGroups = useMemo<CommandPaletteView["groups"]>(
    () => [
      {
        value: "environments",
        label: "Environments",
        items: buildAddProjectEnvironmentItems(
          addProjectEnvironmentOptions,
          startAddProjectSourceSelection,
        ),
      },
    ],
    [addProjectEnvironmentOptions, startAddProjectSourceSelection],
  );

  const openAddProjectFlow = useCallback(() => {
    if (addProjectEnvironmentOptions.length > 1 || defaultAddProjectEnvironmentId === null) {
      pushPaletteView({
        addonIcon: <FolderPlusIcon className={ADDON_ICON_CLASS} />,
        groups: addProjectEnvironmentGroups,
      });
      return;
    }

    const environmentId = defaultAddProjectEnvironmentId;
    if (!environmentId) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Unable to browse projects",
          description: "No environment is available.",
        }),
      );
      return;
    }

    void startAddProjectSourceSelection(environmentId);
  }, [
    addProjectEnvironmentGroups,
    addProjectEnvironmentOptions.length,
    defaultAddProjectEnvironmentId,
    pushPaletteView,
    startAddProjectSourceSelection,
  ]);

  const browseTo = useCallback(
    async (name: string): Promise<void> => {
      const nextQuery = appendBrowsePathSegment(query, name);
      await browseNavigation.run(
        () => prefetchBrowsePath(getBrowseDirectoryPath(nextQuery)),
        () => {
          setHighlightedItemValue(null);
          setQuery(nextQuery);
          incrementBrowseGeneration();
        },
      );
    },
    [
      browseNavigation,
      incrementBrowseGeneration,
      prefetchBrowsePath,
      query,
      setHighlightedItemValue,
      setQuery,
    ],
  );

  const browseUp = useCallback(async (): Promise<void> => {
    const parentPath = browsePath.parentPath;
    if (parentPath === null) {
      return;
    }

    await browseNavigation.run(
      () => prefetchBrowsePath(parentPath),
      () => {
        setHighlightedItemValue(null);
        setQuery(parentPath);
        incrementBrowseGeneration();
      },
    );
  }, [
    browseNavigation,
    browsePath.parentPath,
    incrementBrowseGeneration,
    prefetchBrowsePath,
    setHighlightedItemValue,
    setQuery,
  ]);

  // Resolve the add-project path from browse data when available. When the
  // query has a trailing separator (e.g. "~/projects/foo/"), parentPath is the
  // directory itself. Otherwise the user typed a partial leaf name, so we need
  // the exact browse entry's fullPath or fall back to the raw query.
  const resolvedAddProjectPath = hasTrailingPathSeparator(query)
    ? (browseResult?.parentPath ?? query.trim())
    : (exactBrowseEntry?.fullPath ?? query.trim());

  const canBrowseUp = !relativePathNeedsActiveProject && browsePath.canBrowseUp;

  const browseGroups = buildBrowseGroups({
    browseEntries: visibleBrowseEntries,
    browseQuery: query,
    canBrowseUp,
    upIcon: <CornerLeftUpIcon className={ITEM_ICON_CLASS} />,
    directoryIcon: <FolderIcon className={ITEM_ICON_CLASS} />,
    browseUp,
    browseTo,
  });
  const cloneDestinationBrowseGroups = useMemo(
    () =>
      browseGroups.map((group) =>
        group.value === "directories" ? { ...group, label: "Select where to clone" } : group,
      ),
    [browseGroups],
  );

  const hasHighlightedBrowseItem = highlightedItemValue?.startsWith("browse:") ?? false;
  const canSubmitBrowsePath =
    isBrowsing && !relativePathNeedsActiveProject && canBrowseEnvironmentCreateProject;
  const willCreateProjectPath =
    canSubmitBrowsePath &&
    !isBrowsePending &&
    query.trim().length > 0 &&
    !hasHighlightedBrowseItem &&
    (hasTrailingPathSeparator(query) ? !browseResult : exactBrowseEntry === null);
  const submitActionLabel = isCloneDestinationStep
    ? willCreateProjectPath
      ? "Create & Clone"
      : "Clone"
    : willCreateProjectPath
      ? "Create & Add"
      : "Add";

  const {
    fileManagerName,
    canOpenProjectFromFileManager,
    isPickingProjectFolder,
    handleOpenProjectFromFileManager,
  } = useCommandPaletteFileManagerPicker({
    isBrowsing,
    query,
    browseDirectoryPath,
    browseResultParentPath: browseResult?.parentPath,
    browseEnvironmentId,
    browseEnvironmentPlatform,
    browseEnvironmentIsDesktopLocal,
    browseDesktopInstanceId,
    primaryEnvironmentId,
    currentProjectCwdForBrowse,
    environments,
    desktopLocalBootstraps,
    handleAddProject,
    handleAddProjectForEnvironment,
  });

  const resetCloneFlow = useCallback(() => {
    setAddProjectCloneFlow(null);
  }, []);

  const resetEnvironmentId = useCallback(() => {
    setAddProjectEnvironmentId(null);
  }, []);

  const resolveSourceSelectionGroups = useCallback(
    (currentView: CommandPaletteView | null): CommandPaletteView["groups"] | null => {
      const sourceSelectionViewValue =
        addProjectEnvironmentId === null ? null : `sources:${addProjectEnvironmentId}`;
      if (
        addProjectEnvironmentId !== null &&
        currentView !== null &&
        currentView.groups[0]?.value === sourceSelectionViewValue
      ) {
        return buildAddProjectSourceGroups(
          addProjectEnvironmentId,
          buildAddProjectRemoteSourceReadiness(sourceControlDiscovery.data),
        );
      }
      return null;
    },
    [addProjectEnvironmentId, buildAddProjectSourceGroups, sourceControlDiscovery.data],
  );

  return {
    browseGeneration,
    addProjectEnvironmentId,
    addProjectCloneFlow,
    defaultAddProjectEnvironmentId,
    wslAddProjectEnvironmentOption,
    isBrowsing,
    isRemoteProjectCloneFlow,
    relativePathNeedsActiveProject,
    browseGroups,
    cloneDestinationBrowseGroups,
    remoteProjectContext,
    resolvedAddProjectPath,
    hasHighlightedBrowseItem,
    canSubmitBrowsePath,
    willCreateProjectPath,
    isCloneDestinationStep,
    submitActionLabel,
    remoteProjectButtonLabel,
    isRemoteProjectPending,
    canSubmitRemoteProjectFlow,
    canBrowseEnvironmentCreateProject,
    fileManagerName,
    canOpenProjectFromFileManager,
    isPickingProjectFolder,
    resetCloneFlow,
    resetEnvironmentId,
    resolveSourceSelectionGroups,
    startAddProjectBrowse,
    openAddProjectFlow,
    handleAddProject,
    submitAddProjectCloneFlow,
    handleOpenProjectFromFileManager,
  };
}
