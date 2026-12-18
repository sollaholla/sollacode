import type { EnvironmentId } from "@t3tools/contracts";
import {
  ChevronDownIcon,
  EllipsisIcon,
  FolderIcon,
  FolderPlusIcon,
  SearchIcon,
  ServerIcon,
  SquarePenIcon,
} from "lucide-react";
import type { MouseEvent as ReactMouseEvent } from "react";

import { openCommandPalette } from "../../../commandPaletteBus";
import type { SidebarProjectSnapshot } from "../../../sidebarProjectGrouping";
import { AgentStackSidebarEntry } from "../../agents/AgentStackSidebarEntry";
import { OrchestratorSidebarEntry } from "../../orchestrator/OrchestratorSidebarEntry";
import { VibeSidebarEntry } from "../../vibe/VibeSidebarEntry";
import { ProjectFavicon } from "../../ProjectFavicon";
import { Kbd } from "../../ui/kbd";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "../../ui/menu";
import { SidebarGroup, SidebarMenuButton } from "../../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";

export interface SidebarV2TopControlsProps {
  readonly commandPaletteShortcutLabel: string | null;
  readonly newThreadShortcutLabel: string | null;
  readonly hasProjects: boolean;
  readonly projectGroups: readonly SidebarProjectSnapshot[];
  readonly scopedProjectGroup: SidebarProjectSnapshot | null;
  readonly projectScopeKey: string | null;
  readonly onProjectScopeKeyChange: (nextScopeKey: string | null) => void;
  readonly projectScopeMenuOpen: boolean;
  readonly onProjectScopeMenuOpenChange: (open: boolean) => void;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly isMobile: boolean;
  readonly onCloseMobileSidebar: () => void;
  readonly onNewThreadClick: () => void;
  readonly onOpenAddProject: () => void;
  readonly onProjectActions: (
    event: ReactMouseEvent<HTMLElement>,
    projectGroup: SidebarProjectSnapshot,
  ) => void;
}

export function SidebarV2TopControls(props: SidebarV2TopControlsProps) {
  const {
    commandPaletteShortcutLabel,
    hasProjects,
    isMobile,
    newThreadShortcutLabel,
    onCloseMobileSidebar,
    onNewThreadClick,
    onOpenAddProject,
    onProjectActions,
    onProjectScopeKeyChange,
    onProjectScopeMenuOpenChange,
    primaryEnvironmentId,
    projectGroups,
    projectScopeKey,
    projectScopeMenuOpen,
    scopedProjectGroup,
  } = props;

  return (
    <SidebarGroup className="gap-1 max-md:gap-0.5 p-2">
      <div className="flex items-center gap-1">
        <div className="min-w-0 flex-1">
          {/* Opens the palette over the bus rather than as a Dialog.Trigger:
              CommandPaletteLoader mounts the CommandDialog root lazily, so
              no root exists at startup for a trigger to attach to. */}
          <SidebarMenuButton
            type="button"
            aria-label="Search chats, settings and commands"
            aria-haspopup="dialog"
            className="h-8 rounded-md bg-sidebar-control-surface px-[calc(--spacing(2.5)-1px)] font-normal text-sidebar-muted-foreground border border-input hover:bg-sidebar-row-hover focus-visible:ring-offset-2 focus-visible:ring-offset-sidebar"
            data-testid="command-palette-trigger"
            onClick={() => openCommandPalette()}
          >
            <SearchIcon />
            <div className="flex-1 truncate text-left">Search</div>
            {commandPaletteShortcutLabel ? (
              <Kbd className="mr-px hidden h-4 min-w-0 rounded-sm border border-sidebar-border bg-surface-hover px-1.5 text-[10px] text-sidebar-muted-foreground md:inline-flex pointer-coarse:hidden">
                {commandPaletteShortcutLabel}
              </Kbd>
            ) : null}
          </SidebarMenuButton>
        </div>
        <div className="shrink-0">
          <Tooltip>
            <TooltipTrigger
              render={
                <SidebarMenuButton
                  size="icon"
                  type="button"
                  className="focus-visible:ring-offset-2 focus-visible:ring-offset-sidebar"
                  onClick={onNewThreadClick}
                  disabled={!hasProjects}
                  aria-label="New thread"
                />
              }
            >
              <SquarePenIcon />
            </TooltipTrigger>
            <TooltipPopup side="right">
              {newThreadShortcutLabel ? `New thread (${newThreadShortcutLabel})` : "New thread"}
            </TooltipPopup>
          </Tooltip>
        </div>
      </div>
      {projectGroups.length > 0 ? (
        <div className="flex items-center gap-1">
          <Menu open={projectScopeMenuOpen} onOpenChange={onProjectScopeMenuOpenChange}>
            <MenuTrigger
              render={
                <SidebarMenuButton
                  aria-label="Filter threads by project"
                  className="min-w-0 flex-1 focus-visible:ring-offset-2 focus-visible:ring-offset-sidebar"
                />
              }
            >
              {scopedProjectGroup ? (
                <ProjectFavicon
                  environmentId={scopedProjectGroup.environmentId}
                  cwd={scopedProjectGroup.workspaceRoot}
                  projectName={scopedProjectGroup.displayName}
                  className="size-4 shrink-0"
                />
              ) : (
                <FolderIcon className="size-4 shrink-0" />
              )}
              <span className="min-w-0 flex-1 truncate">
                {scopedProjectGroup?.displayName ?? "All Projects"}
              </span>
              <ChevronDownIcon className="-mr-px size-4 shrink-0" />
            </MenuTrigger>
            <MenuPopup align="start" className="w-(--anchor-width)">
              <MenuRadioGroup
                value={projectScopeKey ?? "all"}
                onValueChange={(value) =>
                  onProjectScopeKeyChange(value === "all" ? null : (value as string))
                }
              >
                <MenuRadioItem
                  value="all"
                  closeOnClick
                  className="h-8 min-h-8 px-1 py-0 text-sm font-medium [&>span:last-child]:flex [&>span:last-child]:min-w-0 [&>span:last-child]:items-center [&>span:last-child]:gap-2"
                >
                  <FolderIcon className="size-4 shrink-0" />
                  <span className="min-w-0 truncate text-sm">All Projects</span>
                </MenuRadioItem>
                {projectGroups.map((project) => {
                  const scopeKey = project.projectKey;
                  return (
                    <div key={scopeKey} className="flex min-w-0 items-center gap-0.5">
                      <MenuRadioItem
                        value={scopeKey}
                        closeOnClick
                        className="h-8 min-h-8 min-w-0 flex-1 px-1 py-0 text-sm font-medium [&>span:last-child]:flex [&>span:last-child]:min-w-0 [&>span:last-child]:items-center [&>span:last-child]:gap-2"
                      >
                        <ProjectFavicon
                          environmentId={project.environmentId}
                          cwd={project.workspaceRoot}
                          projectName={project.displayName}
                          className="size-4 shrink-0"
                        />
                        <span className="min-w-0 truncate text-sm">{project.displayName}</span>
                        {primaryEnvironmentId !== null &&
                        project.environmentId !== primaryEnvironmentId ? (
                          <ServerIcon
                            aria-hidden
                            className="size-3.5 shrink-0 text-muted-foreground"
                          />
                        ) : null}
                      </MenuRadioItem>
                      <MenuItem
                        closeOnClick
                        aria-label={`Project actions for ${project.displayName}`}
                        title={`Project actions for ${project.displayName}`}
                        className="inline-flex size-8 min-h-8 max-md:min-h-8 pointer-coarse:min-h-8 sm:min-h-8 sm:pointer-coarse:min-h-8 shrink-0 cursor-pointer items-center justify-center rounded-md p-0 text-muted-foreground hover:bg-accent hover:text-foreground data-highlighted:bg-accent data-highlighted:text-foreground"
                        onClick={(event) => {
                          void onProjectActions(event, project);
                        }}
                      >
                        <EllipsisIcon className="size-3.5" />
                      </MenuItem>
                    </div>
                  );
                })}
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
          <Tooltip>
            <TooltipTrigger
              render={
                <SidebarMenuButton
                  size="icon"
                  className="shrink-0 focus-visible:ring-offset-2 focus-visible:ring-offset-sidebar"
                  onClick={onOpenAddProject}
                  type="button"
                  aria-label="New project"
                />
              }
            >
              <FolderPlusIcon />
            </TooltipTrigger>
            <TooltipPopup side="right">New project</TooltipPopup>
          </Tooltip>
        </div>
      ) : null}
      <VibeSidebarEntry onNavigate={isMobile ? onCloseMobileSidebar : undefined} />
      <OrchestratorSidebarEntry onNavigate={isMobile ? onCloseMobileSidebar : undefined} />
      <AgentStackSidebarEntry />
    </SidebarGroup>
  );
}
