import { isQuickChatProjectId } from "@t3tools/shared/orchestratorIds";
import { QUICK_CHAT_PROJECT_NAME, type ScopedProjectRef } from "@t3tools/contracts";
import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import { FolderPlusIcon, MessageSquareIcon } from "lucide-react";
import { useCallback, useMemo } from "react";

import { openCommandPalette } from "~/commandPaletteBus";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useClientSettings } from "~/hooks/useSettings";
import { selectProjectGroupingSettings } from "~/logicalProject";
import {
  buildSidebarProjectPickerEntries,
  buildSidebarProjectSnapshots,
} from "~/sidebarProjectGrouping";
import { useListedProjects, useProjects, useThreadShells } from "~/state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { sortLogicalProjectsForSidebar } from "../Sidebar.logic";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";

const NO_PROJECT_MENU_VALUE = "__solla_no_project__";

interface DraftHeroHeadlineProps {
  readonly activeProjectRef: ScopedProjectRef | null;
  readonly activeProjectTitle: string | null;
}

export function DraftHeroHeadline({
  activeProjectRef,
  activeProjectTitle,
}: DraftHeroHeadlineProps) {
  const projects = useListedProjects();
  const allProjects = useProjects();
  const threads = useThreadShells();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const projectSortOrder = useClientSettings((settings) => settings.sidebarProjectSortOrder);
  const handleNewThread = useNewThreadHandler();
  const openAddProject = useCallback(() => openCommandPalette({ open: "add-project" }), []);

  const quickChatProject = useMemo(() => {
    const quickChatProjects = allProjects.filter((project) => isQuickChatProjectId(project.id));
    if (quickChatProjects.length === 0) return null;
    if (primaryEnvironmentId !== null) {
      const primary = quickChatProjects.find(
        (project) => project.environmentId === primaryEnvironmentId,
      );
      if (primary) return primary;
    }
    return quickChatProjects[0] ?? null;
  }, [allProjects, primaryEnvironmentId]);

  const environmentLabelById = useMemo(
    () =>
      new Map(
        environments.map((environment) => [environment.environmentId, environment.label] as const),
      ),
    [environments],
  );
  const projectGroups = useMemo(
    () =>
      sortLogicalProjectsForSidebar(
        buildSidebarProjectSnapshots({
          projects,
          settings: projectGroupingSettings,
          primaryEnvironmentId,
          resolveEnvironmentLabel: (environmentId) =>
            environmentLabelById.get(environmentId) ?? null,
        }),
        threads,
        projectSortOrder,
      ),
    [
      environmentLabelById,
      primaryEnvironmentId,
      projectGroupingSettings,
      projectSortOrder,
      projects,
      threads,
    ],
  );
  const projectPickerEntries = useMemo(
    () =>
      buildSidebarProjectPickerEntries({
        groups: projectGroups,
        preferredProjectRef: activeProjectRef,
      }),
    [activeProjectRef, projectGroups],
  );
  const projectEntryByKey = useMemo(
    () => new Map(projectPickerEntries.map((entry) => [entry.group.projectKey, entry] as const)),
    [projectPickerEntries],
  );
  const isQuickChatActive =
    activeProjectRef !== null && isQuickChatProjectId(activeProjectRef.projectId);
  const activeProjectGroup =
    activeProjectRef === null || isQuickChatActive
      ? null
      : (projectGroups.find((group) =>
          group.memberProjectRefs.some(
            (projectRef) => scopedProjectKey(projectRef) === scopedProjectKey(activeProjectRef),
          ),
        ) ?? null);
  const activeProjectKey = isQuickChatActive
    ? NO_PROJECT_MENU_VALUE
    : (activeProjectGroup?.projectKey ?? "");
  const activeProjectDisplayName = isQuickChatActive
    ? QUICK_CHAT_PROJECT_NAME
    : (activeProjectGroup?.displayName ?? activeProjectTitle);
  const hasResolvedProject = isQuickChatActive || activeProjectTitle !== null;
  const canChooseProject = projectPickerEntries.length > 0 || quickChatProject !== null;
  const shouldShowProjectMenu = canChooseProject;

  const projectSelector = shouldShowProjectMenu ? (
    <Menu>
      <MenuTrigger
        aria-label={hasResolvedProject ? "Change project" : "Choose a project"}
        className="group/project-trigger pointer-events-auto inline-flex max-w-64 items-center align-baseline text-foreground max-sm:min-h-11 sm:inline-block focus-visible:rounded-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        title={activeProjectDisplayName ?? undefined}
      >
        <span className="truncate border-foreground/60 border-b border-dotted transition-colors group-hover/project-trigger:border-foreground/80">
          {activeProjectDisplayName ?? "Choose a project"}
        </span>
      </MenuTrigger>
      <MenuPopup align="center" className="max-h-80 min-w-44! w-max max-w-64 overflow-y-auto">
        <MenuRadioGroup
          value={activeProjectKey}
          onValueChange={(value) => {
            if (value === NO_PROJECT_MENU_VALUE) {
              if (!quickChatProject || isQuickChatActive) return;
              void handleNewThread(
                scopeProjectRef(quickChatProject.environmentId, quickChatProject.id),
                { replace: true },
              );
              return;
            }
            const entry = projectEntryByKey.get(value as string);
            if (!entry || value === activeProjectKey) {
              return;
            }
            const project = entry.targetProject;
            void handleNewThread(scopeProjectRef(project.environmentId, project.id), {
              replace: true,
            });
          }}
        >
          {quickChatProject ? (
            <MenuRadioItem value={NO_PROJECT_MENU_VALUE} closeOnClick>
              <span className="flex min-w-0 items-center gap-1.5">
                <MessageSquareIcon
                  className="size-3.5 shrink-0 text-muted-foreground"
                  aria-hidden
                />
                <span className="truncate">{QUICK_CHAT_PROJECT_NAME}</span>
              </span>
            </MenuRadioItem>
          ) : null}
          {quickChatProject && projectPickerEntries.length > 0 ? <MenuSeparator /> : null}
          {projectPickerEntries.map(({ group }) => {
            return (
              <MenuRadioItem key={group.projectKey} value={group.projectKey} closeOnClick>
                <span className="block min-w-0 truncate" title={group.displayName}>
                  {group.displayName}
                </span>
              </MenuRadioItem>
            );
          })}
        </MenuRadioGroup>
        <MenuSeparator />
        <MenuItem onClick={openAddProject}>
          <FolderPlusIcon />
          New project
        </MenuItem>
      </MenuPopup>
    </Menu>
  ) : (
    <button
      type="button"
      onClick={openAddProject}
      className="group/project-trigger pointer-events-auto inline-flex cursor-pointer items-center text-muted-foreground transition-colors hover:text-foreground max-sm:min-h-11 sm:inline focus-visible:rounded-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="border-muted-foreground/50 border-b border-dotted transition-colors group-hover/project-trigger:border-foreground/70">
        {activeProjectTitle ?? "Add a project"}
      </span>
    </button>
  );

  return (
    <div className="mx-auto w-full max-w-5xl text-center">
      <h2
        data-chat-draft-headline="true"
        className="font-normal text-2xl text-foreground tracking-tight [overflow-wrap:anywhere] sm:text-3xl"
      >
        {isQuickChatActive ? (
          <>What should we chat about?</>
        ) : hasResolvedProject ? (
          <>What should we build in {projectSelector}?</>
        ) : canChooseProject ? (
          <>{projectSelector} to start</>
        ) : (
          <>Add a project to start</>
        )}
      </h2>
      {isQuickChatActive ? (
        <p className="mt-1.5 text-sm text-muted-foreground">Quick chat · {projectSelector}</p>
      ) : null}
    </div>
  );
}
