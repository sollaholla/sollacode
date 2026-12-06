import { autoAnimate } from "@formkit/auto-animate";
import { useAtomValue } from "@effect/atom-react";
import type { SidebarThreadViewMode } from "@t3tools/client-runtime/state/sidebar-inbox-grouping";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts";
import type { ProviderDescriptorLike } from "@t3tools/shared/providerDriver";
import { CheckIcon, ChevronDownIcon, PlusIcon, SlidersHorizontalIcon } from "lucide-react";
import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { useParams } from "@tanstack/react-router";

import { openCommandPalette } from "../commandPaletteBus";
import { useComposerDraftStore } from "../composerDraftStore";
import { isElectron } from "../env";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useClientSettings } from "../hooks/useSettings";
import { shortcutLabelForCommand } from "../keybindings";
import { startNewThreadFromContext } from "../lib/chatThreadActions";
import { getProjectOrderKey, selectProjectGroupingSettings } from "../logicalProject";
import { deriveProviderInstanceEntries, type ProviderInstanceEntry } from "../providerInstances";
import { deriveWorkingSideChatsByParent } from "../sideChat";
import {
  buildSidebarProjectSnapshots,
  type SidebarProjectSnapshot,
} from "../sidebarProjectGrouping";
import { useStartupResumeStore } from "../startupResumeStore";
import { useListedProjects, useProjects, useThreadShells } from "../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import {
  environmentSidebarServerMetaAtom,
  primaryServerKeybindingsAtom,
  primaryServerProvidersAtom,
} from "../state/server";
import { resolveActiveThreadRouteRef, resolveThreadRouteTarget } from "../threadRoutes";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { legacyProjectCwdPreferenceKey, useUiStateStore } from "../uiStateStore";
import { cn } from "~/lib/utils";
import { orderItemsByPreferredIds, sortLogicalProjectsForSidebar } from "./Sidebar.logic";
import { SidebarChromeFooter, SidebarChromeHeader } from "./sidebar/SidebarChrome";
import { SidebarV2ProjectSettingsDialog } from "./sidebar/v2/SidebarV2ProjectSettingsDialog";
import { SidebarV2ThreadsList } from "./sidebar/v2/SidebarV2ThreadsList";
import { SidebarV2TopControls } from "./sidebar/v2/SidebarV2TopControls";
import { useSidebarV2KeyboardNavigation } from "./sidebar/v2/useSidebarV2KeyboardNavigation";
import { useSidebarV2ThreadActions } from "./sidebar/v2/useSidebarV2ThreadActions";
import { useSidebarV2ThreadPartition } from "./sidebar/v2/useSidebarV2ThreadPartition";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "./ui/menu";
import { SidebarContent, SidebarGroup, useSidebar } from "./ui/sidebar";
import { navigateAfterMobileSidebarClose } from "./ui/sidebarState";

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

  const { jumpLabelByKey, showJumpHints } = useSidebarV2KeyboardNavigation({
    keybindings,
    orderedThreadKeys,
    threadByKey,
    routeThreadRef,
    routeThreadKey,
    navigateToThread,
  });

  const attachListAutoAnimateRef = useCallback((node: HTMLUListElement | null) => {
    if (!node) return;
    autoAnimate(node, { duration: 150, easing: "ease-out" });
  }, []);

  const closeMobileSidebar = useCallback(() => setOpenMobile(false), [setOpenMobile]);

  // New thread defaults to the project you're in (active thread's project,
  // falling back to the top project) — same resolution the command palette
  // uses. The command palette already offers a "New thread in..." submenu
  // for multi-project setups.
  const handleNewThreadClick = useCallback(() => {
    // One project: nothing to pick, create immediately.
    if (projectGroups.length <= 1) {
      navigateAfterMobileSidebarClose({
        isMobile,
        closeMobileSidebar,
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
      closeMobileSidebar,
      navigate: () => openCommandPalette({ open: "new-thread-in" }),
    });
  }, [closeMobileSidebar, isMobile, newThreadContext, projectGroups.length]);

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
    <SidebarV2TopControls
      commandPaletteShortcutLabel={commandPaletteShortcutLabel}
      newThreadShortcutLabel={newThreadShortcutLabel}
      hasProjects={projects.length > 0}
      projectGroups={projectGroups}
      scopedProjectGroup={scopedProjectGroup}
      projectScopeKey={projectScopeKey}
      onProjectScopeKeyChange={setProjectScopeKey}
      projectScopeMenuOpen={projectScopeMenuOpen}
      onProjectScopeMenuOpenChange={setProjectScopeMenuOpen}
      primaryEnvironmentId={primaryEnvironmentId}
      isMobile={isMobile}
      onCloseMobileSidebar={closeMobileSidebar}
      onNewThreadClick={handleNewThreadClick}
      onOpenAddProject={openAddProjectCommandPalette}
      onProjectActions={handleProjectActions}
    />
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
            <SidebarV2ThreadsList
              useFullSidebarScroll={useFullSidebarScroll}
              sidebarV2ViewMode={sidebarV2ViewMode}
              activeThreads={activeThreads}
              groupedActiveThreads={groupedActiveThreads}
              visibleGroupedThreads={visibleGroupedThreads}
              sidebarV2GroupExpanded={sidebarV2GroupExpanded}
              setSidebarV2GroupExpanded={setSidebarV2GroupExpanded}
              snoozedThreads={snoozedThreads}
              snoozedShelfExpanded={snoozedShelfExpanded}
              toggleSnoozedShelf={toggleSnoozedShelf}
              visibleSnoozedThreads={visibleSnoozedThreads}
              settledThreads={settledThreads}
              settledShelfExpanded={settledShelfExpanded}
              toggleSettledShelf={toggleSettledShelf}
              visibleSettledThreads={visibleSettledThreads}
              renderedSettledThreads={renderedSettledThreads}
              hiddenSettledCount={hiddenSettledCount}
              showMoreSettled={showMoreSettled}
              clearingSettled={clearingSettled}
              clearSettledThreads={clearSettledThreads}
              snoozeNow={snoozeNow}
              totalThreadCount={totalThreadCount}
              hasProjects={projects.length > 0}
              scopedProjectGroup={scopedProjectGroup}
              openAddProjectCommandPalette={openAddProjectCommandPalette}
              attachListAutoAnimateRef={attachListAutoAnimateRef}
              serverConfigs={serverConfigs}
              routeThreadKey={routeThreadKey}
              showJumpHints={showJumpHints}
              jumpLabelByKey={jumpLabelByKey}
              primaryEnvironmentId={primaryEnvironmentId}
              environmentLabelById={environmentLabelById}
              projectCwdByKey={projectCwdByKey}
              projectDisplayNameByKey={projectDisplayNameByKey}
              providerEntryByEnvironmentId={providerEntryByEnvironmentId}
              fallbackProviderEntryByInstanceId={fallbackProviderEntryByInstanceId}
              allProviderDescriptors={allProviderDescriptors}
              renamingThreadKey={renamingThreadKey}
              renamingTitle={renamingTitle}
              onRenameTitleChange={setRenamingTitle}
              onThreadClick={handleThreadClick}
              onThreadActivate={navigateToThread}
              onStartRename={startThreadRename}
              onCommitRename={commitThreadRename}
              onCancelRename={cancelThreadRename}
              onContextMenu={handleThreadContextMenu}
              onSettle={attemptSettle}
              onUnsettle={attemptUnsettle}
              onSnooze={attemptSnooze}
              onUnsnooze={attemptUnsnooze}
              onChangeRequestState={handleChangeRequestState}
              onTerminalWorkingChange={handleTerminalWorkingChange}
              workingSideChatsByParent={workingSideChatsByParent}
              startupResumePendingByThreadKey={startupResumePendingByThreadKey}
            />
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
