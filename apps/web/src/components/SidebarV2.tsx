import { autoAnimate } from "@formkit/auto-animate";
import { useAtomValue } from "@effect/atom-react";
import { threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import {
  SIDEBAR_INBOX_GROUP_LABELS,
  SIDEBAR_INBOX_GROUP_ORDER,
  type SidebarThreadViewMode,
} from "@t3tools/client-runtime/state/sidebar-inbox-grouping";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts";
import type { ProviderDescriptorLike } from "@t3tools/shared/providerDriver";
import {
  CheckIcon,
  ChevronDownIcon,
  EllipsisIcon,
  FolderIcon,
  FolderPlusIcon,
  PlusIcon,
  SearchIcon,
  ServerIcon,
  SlidersHorizontalIcon,
  SquarePenIcon,
} from "lucide-react";
import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { useParams } from "@tanstack/react-router";

import { isElectron } from "../env";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  shouldShowThreadJumpHintsForModifiers,
  threadJumpCommandForIndex,
  threadJumpIndexFromCommand,
  threadTraversalDirectionFromCommand,
} from "../keybindings";
import { useShortcutModifierState } from "../shortcutModifierState";
import { isTerminalFocused } from "../lib/terminalFocus";
import { isModelPickerOpen } from "../modelPickerVisibility";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { getProjectOrderKey, selectProjectGroupingSettings } from "../logicalProject";
import {
  buildSidebarProjectSnapshots,
  type SidebarProjectSnapshot,
} from "../sidebarProjectGrouping";
import { legacyProjectCwdPreferenceKey, useUiStateStore } from "../uiStateStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { openCommandPalette } from "../commandPaletteBus";
import { startNewThreadFromContext } from "../lib/chatThreadActions";
import { useClientSettings } from "../hooks/useSettings";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import { useListedProjects, useProjects, useThreadShells } from "../state/entities";
import {
  environmentSidebarServerMetaAtom,
  primaryServerKeybindingsAtom,
  primaryServerProvidersAtom,
} from "../state/server";
import { resolveActiveThreadRouteRef, resolveThreadRouteTarget } from "../threadRoutes";
import { cn } from "~/lib/utils";
import {
  orderItemsByPreferredIds,
  resolveAdjacentThreadId,
  sortLogicalProjectsForSidebar,
} from "./Sidebar.logic";
import { snoozeWakeLabel } from "./Sidebar.snooze";
import { ProjectFavicon } from "./ProjectFavicon";
import { deriveProviderInstanceEntries, type ProviderInstanceEntry } from "../providerInstances";
import { Kbd } from "./ui/kbd";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "./ui/menu";
import { SidebarContent, SidebarGroup, SidebarMenuButton, useSidebar } from "./ui/sidebar";
import { SidebarChromeFooter, SidebarChromeHeader } from "./sidebar/SidebarChrome";
import { SidebarV2DropdownSection, SidebarV2ScrollPane } from "./sidebar/SidebarV2DropdownSection";
import { OrchestratorSidebarEntry } from "./orchestrator/OrchestratorSidebarEntry";
import { navigateAfterMobileSidebarClose } from "./ui/sidebarState";
import { AgentStackSidebarEntry } from "./agents/AgentStackSidebarEntry";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "./ui/tooltip";
import { useComposerDraftStore } from "../composerDraftStore";
import { isAutoResumePendingWork } from "../agentMode";
import { deriveWorkingSideChatsByParent, sideChatParentActivityKey } from "../sideChat";
import { useStartupResumeStore } from "../startupResumeStore";
import { SidebarV2ProjectSettingsDialog } from "./sidebar/v2/SidebarV2ProjectSettingsDialog";
import { SidebarV2Row } from "./sidebar/v2/SidebarV2Row";
import { useSidebarV2ThreadActions } from "./sidebar/v2/useSidebarV2ThreadActions";
import {
  SETTLED_TAIL_PAGE_COUNT,
  useSidebarV2ThreadPartition,
} from "./sidebar/v2/useSidebarV2ThreadPartition";

const THREADS_SECTION_BODY_ID = "sidebar-v2-threads-section";

export default function SidebarV2() {
  const projects = useListedProjects();
  // Every project, Solla Code's own included: a Storage cleanup chat sits in
  // the thread list but its workspace is never a listed project.
  const allProjects = useProjects();
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const threads = useThreadShells();
  const startupResumePendingByThreadKey = useStartupResumeStore(
    (state) => state.pendingStartedAtByThreadKey,
  );
  const workingSideChatsByParent = useMemo(
    () => deriveWorkingSideChatsByParent(threads, startupResumePendingByThreadKey),
    [startupResumePendingByThreadKey, threads],
  );
  const { isMobile, setOpenMobile } = useSidebar();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const autoSettleAfterDays = useClientSettings((s) => s.sidebarAutoSettleAfterDays);
  const agentStackEnabled = useClientSettings((s) => s.agentStackEnabled);
  const confirmThreadDelete = useClientSettings((s) => s.confirmThreadDelete);
  const sidebarProjectSortOrder = useClientSettings((s) => s.sidebarProjectSortOrder);
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);

  const [projectActionsTarget, setProjectActionsTarget] = useState<SidebarProjectSnapshot | null>(
    null,
  );
  const closeProjectActionsDialog = useCallback(() => setProjectActionsTarget(null), []);
  const [projectScopeMenuOpen, setProjectScopeMenuOpen] = useState(false);
  const newThreadContext = useHandleNewThread();
  const openAddProjectCommandPalette = useCallback(
    () => openCommandPalette({ open: "add-project" }),
    [],
  );
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const clearSelection = useThreadSelectionStore((s) => s.clearSelection);
  const routeTarget = useParams({
    strict: false,
    select: (params) => resolveThreadRouteTarget(params),
  });
  const routeDraftThread = useComposerDraftStore((store) =>
    routeTarget?.kind === "draft" ? store.getDraftSession(routeTarget.draftId) : null,
  );
  const routeThreadRef = useMemo(
    () => resolveActiveThreadRouteRef(routeTarget, routeDraftThread),
    [routeDraftThread, routeTarget],
  );
  const routeThreadKey = routeThreadRef ? scopedThreadKey(routeThreadRef) : null;

  const environmentLabelById = useMemo(
    () =>
      new Map(
        environments.map((environment) => [environment.environmentId, environment.label] as const),
      ),
    [environments],
  );
  const orderedProjects = useMemo(
    () =>
      orderItemsByPreferredIds({
        items: projects,
        preferredIds: projectOrder,
        getId: getProjectOrderKey,
        getPreferenceIds: (project) => [
          getProjectOrderKey(project),
          legacyProjectCwdPreferenceKey(project.workspaceRoot),
        ],
      }),
    [projectOrder, projects],
  );
  const unsortedProjectGroups = useMemo(
    () =>
      buildSidebarProjectSnapshots({
        projects: sidebarProjectSortOrder === "manual" ? orderedProjects : projects,
        settings: projectGroupingSettings,
        primaryEnvironmentId,
        resolveEnvironmentLabel: (environmentId) => environmentLabelById.get(environmentId) ?? null,
      }),
    [
      environmentLabelById,
      orderedProjects,
      primaryEnvironmentId,
      projectGroupingSettings,
      projects,
      sidebarProjectSortOrder,
    ],
  );
  const projectGroups = useMemo(
    () => sortLogicalProjectsForSidebar(unsortedProjectGroups, threads, sidebarProjectSortOrder),
    [sidebarProjectSortOrder, threads, unsortedProjectGroups],
  );
  const serverProviders = useAtomValue(primaryServerProvidersAtom);
  const serverConfigs = useAtomValue(environmentSidebarServerMetaAtom);
  const {
    providerEntryByEnvironmentId,
    fallbackProviderEntryByInstanceId,
    allProviderDescriptors,
  } = useMemo(() => {
    const byEnv = new Map<EnvironmentId, Map<string, ProviderInstanceEntry>>();
    const fallback = new Map<string, ProviderInstanceEntry>();
    const descriptors: ProviderDescriptorLike[] = [];
    const seenDescriptorKeys = new Set<string>();
    const addDescriptors = (providers: ReadonlyArray<ProviderDescriptorLike>) => {
      for (const provider of providers) {
        const key = `${provider.instanceId}\u0000${provider.driver}`;
        if (seenDescriptorKeys.has(key)) continue;
        seenDescriptorKeys.add(key);
        descriptors.push({ instanceId: provider.instanceId, driver: provider.driver });
      }
    };
    const primaryEntries = deriveProviderInstanceEntries(serverProviders);
    for (const entry of primaryEntries) {
      fallback.set(entry.instanceId as string, entry);
    }
    addDescriptors(serverProviders);
    for (const [envId, config] of serverConfigs.entries()) {
      const entries = deriveProviderInstanceEntries(config.providers);
      const envMap = new Map<string, ProviderInstanceEntry>();
      for (const entry of entries) {
        envMap.set(entry.instanceId as string, entry);
        if (!fallback.has(entry.instanceId as string)) {
          fallback.set(entry.instanceId as string, entry);
        }
      }
      byEnv.set(envId, envMap);
      addDescriptors(config.providers);
    }
    return {
      providerEntryByEnvironmentId: byEnv,
      fallbackProviderEntryByInstanceId: fallback,
      allProviderDescriptors: descriptors,
    };
  }, [serverConfigs, serverProviders]);
  const projectCwdByKey = useMemo(
    () =>
      new Map(
        allProjects.map((project) => [
          `${project.environmentId}:${project.id}`,
          project.workspaceRoot,
        ]),
      ),
    [allProjects],
  );
  const projectDisplayNameByKey = useMemo(
    () =>
      new Map([
        // Unlisted workspaces (Storage cleanup) go by their own title.
        ...allProjects.map(
          (project) => [`${project.environmentId}:${project.id}`, project.title] as const,
        ),
        ...projectGroups.flatMap((group) =>
          group.memberProjects.map(
            (project) => [`${project.environmentId}:${project.id}`, group.displayName] as const,
          ),
        ),
      ]),
    [allProjects, projectGroups],
  );

  // Project scope: one menu above the list. Scoping filters the list without
  // making the header width depend on the number or length of project names.
  const [projectScopeKey, setProjectScopeKey] = useState<string | null>(null);
  const scopedProjectGroup = useMemo(
    () =>
      projectScopeKey === null
        ? null
        : (projectGroups.find((project) => project.projectKey === projectScopeKey) ?? null),
    [projectGroups, projectScopeKey],
  );
  const scopedProjectKeys = useMemo(
    () =>
      scopedProjectGroup === null
        ? null
        : new Set(
            scopedProjectGroup.memberProjectRefs.map(
              (projectRef) => `${projectRef.environmentId}:${projectRef.projectId}`,
            ),
          ),
    [scopedProjectGroup],
  );
  useEffect(() => {
    if (projectScopeKey !== null && scopedProjectGroup === null) {
      setProjectScopeKey(null);
    }
  }, [projectScopeKey, scopedProjectGroup]);
  // Scope flips drop the selection: rows selected under the old scope may be
  // hidden now, and bulk actions must never count or touch invisible rows.
  useEffect(() => {
    clearSelection();
  }, [clearSelection, projectScopeKey]);

  const handleProjectActions = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>, projectGroup: SidebarProjectSnapshot) => {
      event.preventDefault();
      event.stopPropagation();
      setProjectScopeMenuOpen(false);
      window.requestAnimationFrame(() => setProjectActionsTarget(projectGroup));
    },
    [],
  );

  const {
    activeThreads,
    snoozedThreads,
    settledThreads,
    snoozeNow,
    visibleSettledThreads,
    hiddenSettledCount,
    showMoreSettled,
    settledShelfExpanded,
    toggleSettledShelf,
    renderedSettledThreads,
    snoozedShelfExpanded,
    toggleSnoozedShelf,
    visibleSnoozedThreads,
    sidebarV2ViewMode,
    setSidebarV2ViewMode,
    sidebarV2GroupExpanded,
    setSidebarV2GroupExpanded,
    groupedActiveThreads,
    visibleGroupedThreads,
    rawFinishedKeys,
    setHeldFinishedThreadKey,
    totalThreadCount,
    orderedThreadKeys,
    threadByKey,
    settledThreadKeys,
    snoozedThreadKeys,
    handleChangeRequestState,
    handleTerminalWorkingChange,
  } = useSidebarV2ThreadPartition({
    threads,
    scopedProjectKeys,
    projectScopeKey,
    routeThreadKey,
    serverConfigs,
    autoSettleAfterDays,
    workingSideChatsByParent,
    startupResumePendingByThreadKey,
  });

  const threadsSectionExpanded = useUiStateStore((state) => state.threadsSectionExpanded);
  const setThreadsSectionExpanded = useUiStateStore((state) => state.setThreadsSectionExpanded);
  const toggleThreadsSection = useCallback(
    () => setThreadsSectionExpanded(!threadsSectionExpanded),
    [setThreadsSectionExpanded, threadsSectionExpanded],
  );

  const {
    navigateToThread,
    renamingThreadKey,
    renamingTitle,
    setRenamingTitle,
    startThreadRename,
    cancelThreadRename,
    commitThreadRename,
    handleThreadClick,
    attemptSettle,
    attemptUnsettle,
    clearingSettled,
    clearSettledThreads,
    attemptUnsnooze,
    attemptSnooze,
    handleThreadContextMenu,
  } = useSidebarV2ThreadActions({
    allThreads: threads,
    orderedThreadKeys,
    threadByKey,
    settledThreads,
    settledThreadKeys,
    snoozedThreadKeys,
    rawFinishedKeys,
    setHeldFinishedThreadKey,
    routeThreadKey,
    workingSideChatsByParent,
    startupResumePendingByThreadKey,
    serverConfigs,
    agentStackEnabled,
    autoSettleAfterDays,
    confirmThreadDelete,
    handleNewThread: newThreadContext.handleNewThread,
    isMobile,
    setOpenMobile,
  });

  const jumpLabelByKey = useMemo(() => {
    const mapping = new Map<string, string>();
    for (const [index, threadKey] of orderedThreadKeys.entries()) {
      const jumpCommand = threadJumpCommandForIndex(index);
      if (!jumpCommand) break;
      const label = shortcutLabelForCommand(keybindings, jumpCommand);
      if (label) mapping.set(threadKey, label);
    }
    return mapping;
  }, [keybindings, orderedThreadKeys]);
  const [showJumpHints, setShowJumpHints] = useState(false);

  // Thread jump (cmd+1..9) and prev/next traversal reuse the same commands as
  // v1 — the keybinding layer is shared, only the ordered list differs.
  const routeTerminalOpen = useTerminalUiStateStore((state) =>
    routeThreadRef
      ? selectThreadTerminalUiState(state.terminalUiStateByThreadKey, routeThreadRef)
          .mainSurface === "terminal"
      : false,
  );
  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) return;
      const command = resolveShortcutCommand(event, keybindings, {
        platform: navigator.platform,
        context: {
          terminalFocus: isTerminalFocused(),
          terminalOpen: routeTerminalOpen,
          modelPickerOpen: isModelPickerOpen(),
        },
      });
      const navigateToThreadKey = (targetThreadKey: string | null) => {
        if (!targetThreadKey) return false;
        const targetThread = threadByKey.get(targetThreadKey);
        if (!targetThread) return false;
        event.preventDefault();
        event.stopPropagation();
        navigateToThread(scopeThreadRef(targetThread.environmentId, targetThread.id));
        return true;
      };
      const traversalDirection = threadTraversalDirectionFromCommand(command);
      if (traversalDirection !== null) {
        navigateToThreadKey(
          resolveAdjacentThreadId({
            threadIds: orderedThreadKeys,
            currentThreadId: routeThreadKey,
            direction: traversalDirection,
          }),
        );
        return;
      }
      const jumpIndex = threadJumpIndexFromCommand(command ?? "");
      if (jumpIndex === null) return;
      navigateToThreadKey(orderedThreadKeys[jumpIndex] ?? null);
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [
    keybindings,
    navigateToThread,
    orderedThreadKeys,
    routeTerminalOpen,
    routeThreadKey,
    threadByKey,
  ]);

  // Same predicate as v1: hints show only while the held modifiers exactly
  // match a thread-jump binding. Adding Shift (screenshots) or Alt no
  // longer matches ⌘1..9, so the overlay hides for chords like ⌘⇧4.
  const shortcutModifiers = useShortcutModifierState();
  const shouldShowJumpHintsNow = shouldShowThreadJumpHintsForModifiers(
    shortcutModifiers,
    keybindings,
    { platform: navigator.platform },
  );
  useEffect(() => {
    setShowJumpHints(shouldShowJumpHintsNow);
  }, [shouldShowJumpHintsNow]);

  const attachListAutoAnimateRef = useCallback((node: HTMLUListElement | null) => {
    if (!node) return;
    autoAnimate(node, { duration: 150, easing: "ease-out" });
  }, []);

  // New thread defaults to the project you're in (active thread's project,
  // falling back to the top project) — same resolution the command palette
  // uses. The command palette already offers a "New thread in..." submenu
  // for multi-project setups.
  const handleNewThreadClick = useCallback(() => {
    // One project: nothing to pick, create immediately.
    if (projectGroups.length <= 1) {
      navigateAfterMobileSidebarClose({
        isMobile,
        closeMobileSidebar: () => setOpenMobile(false),
        startTransition,
        navigate: () => {
          void startNewThreadFromContext({
            activeDraftThread: newThreadContext.activeDraftThread,
            activeThread: newThreadContext.activeThread ?? undefined,
            defaultProjectRef: newThreadContext.defaultProjectRef,
            handleNewThread: newThreadContext.handleNewThread,
          });
        },
      });
      return;
    }
    navigateAfterMobileSidebarClose({
      isMobile,
      closeMobileSidebar: () => setOpenMobile(false),
      navigate: () => openCommandPalette({ open: "new-thread-in" }),
    });
  }, [isMobile, newThreadContext, projectGroups.length, setOpenMobile]);

  const commandPaletteShortcutLabel = shortcutLabelForCommand(keybindings, "commandPalette.toggle");
  // Same resolution as v1: prefer the local-thread binding, fall back to
  // chat.new, no platform gating — web users have working shortcuts too.
  const newThreadShortcutLabel =
    shortcutLabelForCommand(keybindings, "chat.newLocal") ??
    shortcutLabelForCommand(keybindings, "chat.new");
  // On small/mobile layouts, scroll the entire sidebar body together so the
  // Search/Projects/Agents stack does not squeeze Threads into a tiny window.
  // Desktop keeps top controls pinned and gives each thread section its own
  // localized scroll pane.
  const useFullSidebarScroll = isMobile;
  const topControlsGroup = (
    <SidebarGroup className="gap-1 p-2">
      <div className="flex items-center gap-1">
        <div className="min-w-0 flex-1">
          {/* Opens the palette over the bus rather than as a Dialog.Trigger:
              CommandPaletteLoader mounts the CommandDialog root lazily, so
              no root exists at startup for a trigger to attach to. */}
          <SidebarMenuButton
            type="button"
            aria-label="Search chats, settings and commands"
            aria-haspopup="dialog"
            className="h-8 max-md:h-11 rounded-md bg-sidebar-control-surface px-[calc(--spacing(2.5)-1px)] font-normal text-sidebar-muted-foreground border border-input hover:bg-sidebar-row-hover focus-visible:ring-offset-2 focus-visible:ring-offset-sidebar"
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
                  onClick={handleNewThreadClick}
                  disabled={projects.length === 0}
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
          <Menu open={projectScopeMenuOpen} onOpenChange={setProjectScopeMenuOpen}>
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
                  setProjectScopeKey(value === "all" ? null : (value as string))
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
                    <MenuRadioItem
                      key={scopeKey}
                      value={scopeKey}
                      closeOnClick
                      className="h-8 min-h-8 px-1 py-0 text-sm font-medium [&>span:last-child]:flex [&>span:last-child]:min-w-0 [&>span:last-child]:items-center [&>span:last-child]:gap-2"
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
                      <button
                        type="button"
                        aria-label={`Project actions for ${project.displayName}`}
                        title={`Project actions for ${project.displayName}`}
                        className="ml-auto inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:bg-accent focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          void handleProjectActions(event, project);
                        }}
                      >
                        <EllipsisIcon className="size-3.5" />
                      </button>
                    </MenuRadioItem>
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
                  onClick={openAddProjectCommandPalette}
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
      <OrchestratorSidebarEntry onNavigate={isMobile ? () => setOpenMobile(false) : undefined} />
      <AgentStackSidebarEntry />
    </SidebarGroup>
  );
  return (
    <>
      <SidebarChromeHeader isElectron={isElectron} />
      <SidebarContent
        scrollable={useFullSidebarScroll}
        className="gap-0"
        fixedHeader={useFullSidebarScroll ? undefined : topControlsGroup}
      >
        {useFullSidebarScroll ? topControlsGroup : null}
        <SidebarGroup
          className={cn(
            "px-2 pb-1 pt-0",
            threadsSectionExpanded && !useFullSidebarScroll
              ? "min-h-0 flex-1 overflow-hidden"
              : "shrink-0",
          )}
        >
          {/* Pinned section header: never scrolls off-screen. pr-0.5 centres the
              28px buttons on the 32px action buttons above. */}
          <div className="mb-0.5 flex min-w-0 shrink-0 items-center gap-1 pr-0.5 max-md:pr-0">
            <button
              type="button"
              onClick={toggleThreadsSection}
              aria-expanded={threadsSectionExpanded}
              aria-controls={THREADS_SECTION_BODY_ID}
              data-testid="sidebar-v2-threads-section-toggle"
              className="relative flex min-h-6 max-md:min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-left text-[11px] font-semibold uppercase tracking-[0.08em] text-sidebar-muted-foreground transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="min-w-0 truncate">
                {threadsSectionExpanded ? "Threads" : `Threads (${totalThreadCount})`}
              </span>
              <ChevronDownIcon
                aria-hidden
                className={cn(
                  "size-3 shrink-0 opacity-75 transition-transform",
                  !threadsSectionExpanded && "-rotate-90",
                )}
              />
            </button>
            <Menu>
              <MenuTrigger
                render={
                  <button
                    type="button"
                    aria-label="Thread view mode"
                    title={`View mode: ${sidebarV2ViewMode === "grouped" ? "Grouped" : "Simple"}`}
                    data-testid="sidebar-v2-view-mode-trigger"
                    className="relative inline-flex size-7 max-md:size-11 shrink-0 cursor-pointer items-center justify-center rounded-md text-sidebar-muted-foreground/70 transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                }
              >
                <SlidersHorizontalIcon className="size-3.5" />
              </MenuTrigger>
              <MenuPopup side="bottom" align="end" className="w-40">
                <MenuGroup>
                  <MenuGroupLabel>View mode</MenuGroupLabel>
                  <MenuRadioGroup
                    value={sidebarV2ViewMode}
                    onValueChange={(value) => {
                      if (value === "simple" || value === "grouped") {
                        setSidebarV2ViewMode(value as SidebarThreadViewMode);
                      }
                    }}
                  >
                    <MenuRadioItem
                      value="simple"
                      closeOnClick
                      data-testid="sidebar-v2-view-mode-simple"
                      className="text-xs font-medium [&>span:last-child]:flex [&>span:last-child]:items-center [&>span:last-child]:justify-between [&>span:last-child]:gap-2"
                    >
                      <span>Simple</span>
                      {sidebarV2ViewMode === "simple" ? (
                        <CheckIcon aria-hidden className="size-3.5 shrink-0" />
                      ) : null}
                    </MenuRadioItem>
                    <MenuRadioItem
                      value="grouped"
                      closeOnClick
                      data-testid="sidebar-v2-view-mode-grouped"
                      className="text-xs font-medium [&>span:last-child]:flex [&>span:last-child]:items-center [&>span:last-child]:justify-between [&>span:last-child]:gap-2"
                    >
                      <span>Grouped</span>
                      {sidebarV2ViewMode === "grouped" ? (
                        <CheckIcon aria-hidden className="size-3.5 shrink-0" />
                      ) : null}
                    </MenuRadioItem>
                  </MenuRadioGroup>
                </MenuGroup>
              </MenuPopup>
            </Menu>
            {/* Same action as the compose button beside Search, repeated where
                the list it adds to begins, so the section reads as complete on
                its own. */}
            <button
              type="button"
              aria-label="New thread"
              title={
                newThreadShortcutLabel ? `New thread (${newThreadShortcutLabel})` : "New thread"
              }
              className="relative inline-flex size-7 max-md:size-11 shrink-0 cursor-pointer items-center justify-center rounded-md text-sidebar-muted-foreground/70 transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
              onClick={handleNewThreadClick}
              disabled={projects.length === 0}
            >
              <PlusIcon className="size-3.5" />
            </button>
          </div>
          {/* Kept mounted while closed so row rename drafts, selection, and
              auto-animate state survive collapsing the section. */}
          <div
            id={THREADS_SECTION_BODY_ID}
            hidden={!threadsSectionExpanded}
            className={cn(
              useFullSidebarScroll
                ? "min-w-0 flex-col"
                : "min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
              threadsSectionExpanded ? "flex" : "hidden",
            )}
          >
            <TooltipProvider
              key="sidebar-thread-tooltips-150"
              delay={150}
              closeDelay={0}
              timeout={400}
            >
              {(() => {
                const renderThreadRow = (
                  thread: EnvironmentThreadShell,
                  section: "active" | "snoozed" | "settled",
                ) => {
                  const threadKey = scopedThreadKey(
                    scopeThreadRef(thread.environmentId, thread.id),
                  );
                  // Settled and snoozed are the ONLY things that collapse a
                  // row: every other thread is a full card. Density comes
                  // from users (or the auto rules) actually parking work,
                  // not from the sidebar second-guessing what still matters.
                  const isCard = section === "active";
                  const rowVariant = isCard ? "card" : "slim";
                  return (
                    <SidebarV2Row
                      // Keyed per variant on purpose: when a thread settles,
                      // the card fades out in place and the slim row fades
                      // in at its settled position instead of one element
                      // FLIP-sliding through every row in between (rows here
                      // are translucent, so a crossing row reads as text
                      // painted over text).
                      key={`${threadKey}:${rowVariant}`}
                      thread={thread}
                      variant={rowVariant}
                      // Snoozed rows wake; settled rows un-settle (explicit
                      // settles clear the override, auto-settled rows get
                      // pinned active); cards settle.
                      variantAction={
                        section === "snoozed"
                          ? "unsnooze"
                          : section === "settled"
                            ? "unsettle"
                            : "settle"
                      }
                      settlementSupported={
                        serverConfigs.get(thread.environmentId)?.environment.capabilities
                          .threadSettlement === true
                      }
                      snoozeSupported={
                        serverConfigs.get(thread.environmentId)?.environment.capabilities
                          .threadSnooze === true
                      }
                      snoozeWakeLabelText={
                        section === "snoozed" && thread.snoozedUntil != null
                          ? snoozeWakeLabel(thread.snoozedUntil, new Date())
                          : null
                      }
                      // All sections: a woken thread can classify straight
                      // into the settled tail (PR merged while snoozed), and
                      // the wake signal must survive the trip. Still-snoozed
                      // rows resolve to null on their own.
                      wokeAt={threadWokeAt(thread, { now: snoozeNow })}
                      isActive={routeThreadKey === threadKey}
                      jumpLabel={showJumpHints ? (jumpLabelByKey.get(threadKey) ?? null) : null}
                      currentEnvironmentId={primaryEnvironmentId}
                      environmentLabel={environmentLabelById.get(thread.environmentId) ?? null}
                      projectCwd={
                        projectCwdByKey.get(`${thread.environmentId}:${thread.projectId}`) ?? null
                      }
                      projectTitle={
                        projectDisplayNameByKey.get(
                          `${thread.environmentId}:${thread.projectId}`,
                        ) ?? null
                      }
                      providerEntryByInstanceId={
                        providerEntryByEnvironmentId.get(thread.environmentId) ??
                        fallbackProviderEntryByInstanceId
                      }
                      fallbackProviders={allProviderDescriptors}
                      onThreadClick={handleThreadClick}
                      onThreadActivate={navigateToThread}
                      onStartRename={startThreadRename}
                      onRenameTitleChange={setRenamingTitle}
                      onCommitRename={commitThreadRename}
                      onCancelRename={cancelThreadRename}
                      isRenaming={renamingThreadKey === threadKey}
                      renamingTitle={renamingThreadKey === threadKey ? renamingTitle : ""}
                      onContextMenu={handleThreadContextMenu}
                      onSettle={attemptSettle}
                      onUnsettle={attemptUnsettle}
                      onSnooze={attemptSnooze}
                      onUnsnooze={attemptUnsnooze}
                      onChangeRequestState={handleChangeRequestState}
                      onTerminalWorkingChange={handleTerminalWorkingChange}
                      sideChatActivity={
                        workingSideChatsByParent.get(
                          sideChatParentActivityKey(thread.environmentId, thread.id),
                        ) ?? null
                      }
                      startupResumeStartedAt={
                        // The server's own startup-resume obligation is the
                        // durable signal; the local marker bridges this
                        // client's dispatch and is the only signal against
                        // servers that predate pendingWork.
                        isAutoResumePendingWork(thread.pendingWork, "startup-resume")
                          ? (thread.pendingWork?.since ??
                            startupResumePendingByThreadKey[threadKey] ??
                            null)
                          : (startupResumePendingByThreadKey[threadKey] ?? null)
                      }
                    />
                  );
                };

                const hasGroupedSections =
                  sidebarV2ViewMode === "grouped" &&
                  SIDEBAR_INBOX_GROUP_ORDER.some((group) => groupedActiveThreads[group].length > 0);
                let seenFirstSection = sidebarV2ViewMode === "simple" && activeThreads.length > 0;

                return (
                  <div
                    className={cn(
                      "flex min-w-0 flex-col",
                      !useFullSidebarScroll && "min-h-0 flex-1",
                    )}
                  >
                    {sidebarV2ViewMode === "simple" ? (
                      activeThreads.length > 0 ? (
                        <SidebarV2ScrollPane
                          testId="sidebar-v2-active-scroll-pane"
                          scrollable={!useFullSidebarScroll}
                        >
                          <ul
                            ref={attachListAutoAnimateRef}
                            role="list"
                            className="flex flex-col gap-px"
                          >
                            {activeThreads.map((thread) => renderThreadRow(thread, "active"))}
                          </ul>
                        </SidebarV2ScrollPane>
                      ) : null
                    ) : hasGroupedSections ? (
                      SIDEBAR_INBOX_GROUP_ORDER.map((group) => {
                        const groupThreads = groupedActiveThreads[group];
                        if (groupThreads.length === 0) return null;
                        const isFirst = !seenFirstSection;
                        seenFirstSection = true;
                        const expanded = sidebarV2GroupExpanded[group];
                        const pinnedCollapsed =
                          !expanded && visibleGroupedThreads[group].length > 0 ? (
                            <ul role="list" className="flex flex-col gap-px">
                              {visibleGroupedThreads[group].map((thread) =>
                                renderThreadRow(thread, "active"),
                              )}
                            </ul>
                          ) : undefined;
                        return (
                          <SidebarV2DropdownSection
                            key={`inbox-group-${group}`}
                            label={SIDEBAR_INBOX_GROUP_LABELS[group]}
                            count={groupThreads.length}
                            expanded={expanded}
                            onToggle={() => setSidebarV2GroupExpanded(group, !expanded)}
                            scrollable={!useFullSidebarScroll}
                            isFirst={isFirst}
                            toggleTestId={`sidebar-v2-group-${group}-toggle`}
                            sectionTestId={`sidebar-v2-group-${group}`}
                            pinnedCollapsedContent={pinnedCollapsed}
                          >
                            <ul
                              ref={attachListAutoAnimateRef}
                              role="list"
                              className="flex flex-col gap-px"
                            >
                              {groupThreads.map((thread) => renderThreadRow(thread, "active"))}
                            </ul>
                          </SidebarV2DropdownSection>
                        );
                      })
                    ) : null}

                    {snoozedThreads.length > 0
                      ? (() => {
                          const isFirst = !seenFirstSection;
                          seenFirstSection = true;
                          const pinnedCollapsed =
                            !snoozedShelfExpanded && visibleSnoozedThreads.length > 0 ? (
                              <ul role="list" className="flex flex-col gap-px">
                                {visibleSnoozedThreads.map((thread) =>
                                  renderThreadRow(thread, "snoozed"),
                                )}
                              </ul>
                            ) : undefined;
                          return (
                            <SidebarV2DropdownSection
                              label="Snoozed"
                              count={snoozedThreads.length}
                              expanded={snoozedShelfExpanded}
                              onToggle={toggleSnoozedShelf}
                              scrollable={!useFullSidebarScroll}
                              isFirst={isFirst}
                              toggleTestId="sidebar-v2-snoozed-shelf-toggle"
                              sectionTestId="sidebar-v2-snoozed-shelf"
                              pinnedCollapsedContent={pinnedCollapsed}
                            >
                              <ul
                                ref={attachListAutoAnimateRef}
                                role="list"
                                className="flex flex-col gap-px"
                              >
                                {snoozedThreads.map((thread) => renderThreadRow(thread, "snoozed"))}
                              </ul>
                            </SidebarV2DropdownSection>
                          );
                        })()
                      : null}

                    {settledThreads.length > 0
                      ? (() => {
                          const isFirst = !seenFirstSection;
                          seenFirstSection = true;
                          const pinnedCollapsed =
                            !settledShelfExpanded && renderedSettledThreads.length > 0 ? (
                              <ul role="list" className="flex flex-col gap-px">
                                {renderedSettledThreads.map((thread) =>
                                  renderThreadRow(thread, "settled"),
                                )}
                              </ul>
                            ) : undefined;
                          return (
                            <SidebarV2DropdownSection
                              label="Settled"
                              count={settledThreads.length}
                              expanded={settledShelfExpanded}
                              onToggle={toggleSettledShelf}
                              quiet
                              scrollable={!useFullSidebarScroll}
                              isFirst={isFirst}
                              toggleTestId="sidebar-v2-settled-shelf-toggle"
                              sectionTestId="sidebar-v2-settled-shelf"
                              pinnedCollapsedContent={pinnedCollapsed}
                              trailingAction={
                                <button
                                  type="button"
                                  onClick={clearSettledThreads}
                                  disabled={clearingSettled}
                                  data-testid="sidebar-v2-settled-shelf-clear"
                                  title={`Archive all ${settledThreads.length} settled threads`}
                                  className="relative inline-flex min-h-6 min-w-6 max-md:min-h-11 max-md:min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-sm px-1.5 text-xs font-medium text-muted-foreground transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-50"
                                >
                                  {clearingSettled ? "Clearing…" : "Clear"}
                                </button>
                              }
                            >
                              <ul
                                ref={attachListAutoAnimateRef}
                                role="list"
                                className="flex flex-col gap-px"
                              >
                                {visibleSettledThreads.map((thread) =>
                                  renderThreadRow(thread, "settled"),
                                )}
                                {hiddenSettledCount > 0 ? (
                                  <li className="list-none">
                                    <button
                                      type="button"
                                      onClick={showMoreSettled}
                                      className="flex h-9 max-md:h-11 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                    >
                                      <PlusIcon aria-hidden className="size-4 shrink-0" />
                                      Show {Math.min(
                                        hiddenSettledCount,
                                        SETTLED_TAIL_PAGE_COUNT,
                                      )}{" "}
                                      more
                                    </button>
                                  </li>
                                ) : null}
                              </ul>
                            </SidebarV2DropdownSection>
                          );
                        })()
                      : null}
                  </div>
                );
              })()}
            </TooltipProvider>
            {totalThreadCount === 0 ? (
              <div className="flex flex-col items-center gap-2 px-2 py-6 text-center text-xs text-muted-foreground">
                {projects.length === 0 ? (
                  <>
                    <span>No projects yet</span>
                    <button
                      type="button"
                      onClick={openAddProjectCommandPalette}
                      className="inline-flex items-center gap-1.5 rounded-md border border-sidebar-border px-2.5 py-1 text-[11px] font-medium text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                    >
                      <PlusIcon className="-mx-0.5 size-3" />
                      Add project
                    </button>
                  </>
                ) : scopedProjectGroup ? (
                  `No threads in ${scopedProjectGroup.displayName} yet`
                ) : (
                  "No threads yet"
                )}
              </div>
            ) : null}
          </div>
        </SidebarGroup>
      </SidebarContent>
      <SidebarV2ProjectSettingsDialog
        target={projectActionsTarget}
        onClose={closeProjectActionsDialog}
        threads={threads}
        routeTarget={routeTarget}
        projectGroupingSettings={projectGroupingSettings}
      />
      <SidebarChromeFooter />
    </>
  );
}
