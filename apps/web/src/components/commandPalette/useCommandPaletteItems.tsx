import { useAtomValue } from "@effect/atom-react";
import { isSharedBackendChatMode } from "@t3tools/client-runtime/state/shared-backend-selectors";
import { isQuickChatProjectId } from "@t3tools/shared/orchestratorIds";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  canSettle,
  canSnooze,
  effectiveSettled,
  effectiveSnoozed,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  resolveSnoozePresets,
  snoozeWakeDescription,
} from "@t3tools/client-runtime/state/thread-snooze";
import { threadSearchMatchKey } from "@t3tools/client-runtime/state/thread-search";
import type {
  EnvironmentProject,
  EnvironmentThread,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  type ClientSettings,
  type EnvironmentId,
  type ProjectId,
  QUICK_CHAT_PROJECT_NAME,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import {
  AlarmClockIcon,
  ArchiveIcon,
  CheckIcon,
  CircleHelpIcon,
  Code2Icon,
  FileSearchIcon,
  FolderPlusIcon,
  FoldersIcon,
  KeyRoundIcon,
  MessageSquareIcon,
  PaletteIcon,
  RotateCcwIcon,
  SearchIcon,
  ServerIcon,
  SettingsIcon,
  SmartphoneIcon,
  SquarePenIcon,
  TextSearchIcon,
} from "lucide-react";
import { useCallback, useMemo } from "react";

import type { DraftThreadState } from "../../composerDraftStore";
import { useTheme } from "../../hooks/useTheme";
import { useThreadActions } from "../../hooks/useThreadActions";
import {
  resolveThreadActionProjectRef,
  startNewThreadFromContext,
} from "../../lib/chatThreadActions";
import { getLatestThreadForProject, sortThreads } from "../../lib/threadSort";
import { getProjectOrderKey, selectProjectGroupingSettings } from "../../logicalProject";
import { useRightPanelStore } from "../../rightPanelStore";
import {
  buildSidebarProjectPickerEntries,
  buildSidebarProjectSnapshots,
} from "../../sidebarProjectGrouping";
import {
  readEnvironmentSupportsSettlement,
  readEnvironmentSupportsSnooze,
} from "../../state/entities";
import type { EnvironmentPresentation } from "../../state/environments";
import { useThreadSearch } from "../../state/queries";
import { serverEnvironment } from "../../state/server";
import { useSharedBackendCommands, useSharedBackendSnapshot } from "../../state/sharedBackend";
import { buildSharedBackendPaletteItems } from "./sharedBackendPaletteItems";
import { COLOR_THEMES, THEME_CHOICE_GROUPS, themeChoiceLabel } from "../../theme/colorThemes";
import { buildThreadRouteParams } from "../../threadRoutes";
import { legacyProjectCwdPreferenceKey, useUiStateStore } from "../../uiStateStore";
import { useAgentCallPaletteItems } from "../agentCall/useAgentCallPaletteItems";
import type { AgentRenameTarget } from "../agents/RenameAgentDialog";
import { useAgentRenamePaletteItems } from "../agents/useAgentRenamePaletteItems";
import {
  openActiveChatLocalSearch,
  useHasAvailableChatLocalSearchTarget,
} from "../chat/search/chatLocalSearchRegistry";
import {
  ADDON_ICON_CLASS,
  buildProjectActionItems,
  buildRootGroups,
  buildThreadActionItems,
  type CommandPaletteActionItem,
  type CommandPaletteGroup,
  type CommandPaletteSubmenuItem,
  type CommandPaletteView,
  enumerateCommandPaletteItems,
  ITEM_ICON_CLASS,
  RECENT_THREAD_LIMIT,
  type SearchOverlayMode,
} from "../CommandPalette.logic";
import { openWelcomeTourReplay } from "../onboarding/welcomeTourStore";
import { ProjectFavicon } from "../ProjectFavicon";
import { useMessagesHostIsMac } from "../settings/messagesHost";
import { searchSettings } from "../settings/settingsSearchIndex";
import { orderItemsByPreferredIds, sortLogicalProjectsForSidebar } from "../Sidebar.logic";
import { ThreadRowLeadingStatus, ThreadRowTrailingStatus } from "../ThreadStatusIndicators";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { AddProjectEnvironmentOption } from "./addProjectRemote";

export interface UseCommandPaletteItemsOptions {
  readonly onRenameAgent: (target: AgentRenameTarget) => void;
  readonly openOverlayMode: (mode: SearchOverlayMode) => void;
  readonly currentView: CommandPaletteView | null;
  readonly deferredQuery: string;
  readonly isActionsOnly: boolean;
  readonly clientSettings: ClientSettings;
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly allProjects: ReadonlyArray<EnvironmentProject>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly activeThread: EnvironmentThread | null;
  readonly activeDraftThread: DraftThreadState | null;
  readonly defaultProjectRef: ScopedProjectRef | null;
  readonly handleNewThread: (projectRef: ScopedProjectRef) => Promise<void>;
  readonly currentProjectId: ProjectId | null;
  readonly defaultAddProjectEnvironmentId: EnvironmentId | null;
  readonly wslAddProjectEnvironmentOption: AddProjectEnvironmentOption | null;
  readonly openAddProjectFlow: () => void;
  readonly startAddProjectBrowse: (environmentId: EnvironmentId) => Promise<void>;
}

export interface UseCommandPaletteItemsResult {
  readonly projectSearchItems: ReadonlyArray<CommandPaletteActionItem>;
  readonly projectThreadItems: ReadonlyArray<CommandPaletteActionItem>;
  readonly allThreadItems: ReadonlyArray<CommandPaletteActionItem>;
  readonly archivedThreadSearchItems: ReadonlyArray<CommandPaletteActionItem>;
  readonly settingsSearchItems: ReadonlyArray<CommandPaletteActionItem>;
  readonly rootGroups: ReadonlyArray<CommandPaletteGroup>;
  readonly isThreadSearchPending: boolean;
}

/** Toasts a Shared Backend palette command's outcome; `null` means no environment was targeted. */
function toastSharedBackendResult(
  result: { readonly _tag: string } | null,
  successTitle: string,
  failureTitle: string,
): void {
  if (result === null) return;
  toastManager.add(
    stackedThreadToast(
      result._tag === "Success"
        ? { type: "info", title: successTitle }
        : { type: "error", title: failureTitle },
    ),
  );
}

export function useCommandPaletteItems({
  onRenameAgent,
  openOverlayMode,
  currentView,
  deferredQuery,
  isActionsOnly,
  clientSettings,
  environments,
  primaryEnvironmentId,
  projects,
  allProjects,
  threads,
  activeThread,
  activeDraftThread,
  defaultProjectRef,
  handleNewThread,
  currentProjectId,
  defaultAddProjectEnvironmentId,
  wslAddProjectEnvironmentOption,
  openAddProjectFlow,
  startAddProjectBrowse,
}: UseCommandPaletteItemsOptions): UseCommandPaletteItemsResult {
  const navigate = useNavigate();
  const agentCallItems = useAgentCallPaletteItems();
  const agentRenameItems = useAgentRenamePaletteItems(onRenameAgent);
  const hasChatLocalSearchTarget = useHasAvailableChatLocalSearchTarget();
  const { choice: themeChoice, setChoice: setThemeChoice } = useTheme();
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const { settleThread, snoozeThread, unarchiveThread, unsettleThread, unsnoozeThread } =
    useThreadActions();

  const sharedBackendTargetEnvironmentId =
    activeThread?.environmentId ?? activeDraftThread?.environmentId ?? primaryEnvironmentId;
  const sharedBackendTargetConfig = useAtomValue(
    serverEnvironment.configValueAtom(sharedBackendTargetEnvironmentId),
  );
  const sharedBackendTargetIsSharedMode = isSharedBackendChatMode(
    sharedBackendTargetConfig?.settings,
  );
  const sharedBackendSnapshot = useSharedBackendSnapshot(
    sharedBackendTargetEnvironmentId,
    sharedBackendTargetIsSharedMode,
  );
  const sharedBackendCommands = useSharedBackendCommands(sharedBackendTargetEnvironmentId);

  const quickChatProject = useMemo(() => {
    const candidates = allProjects.filter((project) => isQuickChatProjectId(project.id));
    if (candidates.length === 0) return null;
    if (primaryEnvironmentId !== null) {
      const primary = candidates.find((project) => project.environmentId === primaryEnvironmentId);
      if (primary) return primary;
    }
    return candidates[0] ?? null;
  }, [allProjects, primaryEnvironmentId]);

  const environmentIds = useMemo(
    () =>
      environments
        .filter((environment) => environment.connection.phase === "connected")
        .map((environment) => environment.environmentId),
    [environments],
  );
  const threadSearchQuery = currentView === null && !isActionsOnly ? deferredQuery : "";
  const threadSearch = useThreadSearch(environmentIds, threadSearchQuery);
  const threadContentMatchByKey = useMemo(
    () =>
      new Map(
        threadSearch.matches.flatMap((match) =>
          match.source === "user" || match.source === "assistant"
            ? [[threadSearchMatchKey(match), match] as const]
            : [],
        ),
      ),
    [threadSearch.matches],
  );

  const projectGroupingSettings = useMemo(
    () => selectProjectGroupingSettings(clientSettings),
    [clientSettings],
  );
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
        projects: clientSettings.sidebarProjectSortOrder === "manual" ? orderedProjects : projects,
        settings: projectGroupingSettings,
        primaryEnvironmentId,
        resolveEnvironmentLabel: (environmentId) => environmentLabelById.get(environmentId) ?? null,
      }),
    [
      clientSettings.sidebarProjectSortOrder,
      environmentLabelById,
      orderedProjects,
      primaryEnvironmentId,
      projectGroupingSettings,
      projects,
    ],
  );
  const projectGroups = useMemo(
    () =>
      sortLogicalProjectsForSidebar(
        unsortedProjectGroups,
        threads,
        clientSettings.sidebarProjectSortOrder,
      ),
    [clientSettings.sidebarProjectSortOrder, threads, unsortedProjectGroups],
  );
  const contextualProjectRef = useMemo(
    () =>
      resolveThreadActionProjectRef({
        activeDraftThread,
        activeThread: activeThread ?? undefined,
        defaultProjectRef,
        handleNewThread,
      }),
    [activeDraftThread, activeThread, defaultProjectRef, handleNewThread],
  );
  const projectPickerEntries = useMemo(
    () =>
      buildSidebarProjectPickerEntries({
        groups: projectGroups,
        preferredProjectRef: contextualProjectRef,
      }),
    [contextualProjectRef, projectGroups],
  );
  const pickerProjects = useMemo(
    () =>
      projectPickerEntries.map(({ group, targetProject }) => ({
        ...targetProject,
        title: group.displayName,
      })),
    [projectPickerEntries],
  );
  const projectGroupByTargetKey = useMemo(
    () =>
      new Map(
        projectPickerEntries.map(({ group, targetProject }) => [
          `${targetProject.environmentId}:${targetProject.id}`,
          group,
        ]),
      ),
    [projectPickerEntries],
  );

  const projectTitleById = useMemo(
    () => new Map<ProjectId, string>(projects.map((project) => [project.id, project.title])),
    [projects],
  );
  const activeThreadId = activeThread?.id;

  const openProjectFromSearch = useMemo(
    () => async (project: EnvironmentProject) => {
      const group = projectGroupByTargetKey.get(`${project.environmentId}:${project.id}`);
      const groupedProjectKeys = group
        ? new Set(
            group.memberProjectRefs.map(
              (projectRef) => `${projectRef.environmentId}:${projectRef.projectId}`,
            ),
          )
        : null;
      const latestThread = groupedProjectKeys
        ? (sortThreads(
            threads.filter(
              (thread) =>
                thread.archivedAt === null &&
                groupedProjectKeys.has(`${thread.environmentId}:${thread.projectId}`),
            ),
            clientSettings.sidebarThreadSortOrder,
          )[0] ?? null)
        : getLatestThreadForProject(
            threads.filter((thread) => thread.environmentId === project.environmentId),
            project.id,
            clientSettings.sidebarThreadSortOrder,
          );
      if (latestThread) {
        await navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(
            scopeThreadRef(latestThread.environmentId, latestThread.id),
          ),
        });
        return;
      }

      await handleNewThread(scopeProjectRef(project.environmentId, project.id));
    },
    [
      clientSettings.sidebarThreadSortOrder,
      handleNewThread,
      navigate,
      projectGroupByTargetKey,
      threads,
    ],
  );

  const remoteProjectMarker = useCallback(
    (project: { environmentId: string }) =>
      primaryEnvironmentId !== null && project.environmentId !== primaryEnvironmentId ? (
        <ServerIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      ) : null,
    [primaryEnvironmentId],
  );

  const projectSearchItems = useMemo(
    () =>
      buildProjectActionItems({
        projects: pickerProjects,
        valuePrefix: "project",
        searchTerms: (project) => {
          const group = projectGroupByTargetKey.get(`${project.environmentId}:${project.id}`);
          return (
            group?.memberProjects.flatMap((member) => [member.title, member.workspaceRoot]) ?? []
          );
        },
        icon: (project) => (
          <ProjectFavicon
            environmentId={project.environmentId}
            cwd={project.workspaceRoot}
            className={ITEM_ICON_CLASS}
          />
        ),
        titleTrailingContent: remoteProjectMarker,
        runProject: openProjectFromSearch,
      }),
    [openProjectFromSearch, pickerProjects, projectGroupByTargetKey, remoteProjectMarker],
  );

  const noProjectThreadItem = useMemo<CommandPaletteActionItem | null>(() => {
    if (!quickChatProject) return null;
    return {
      kind: "action",
      value: `new-thread-in:${quickChatProject.environmentId}:${quickChatProject.id}`,
      searchTerms: [
        QUICK_CHAT_PROJECT_NAME,
        "quick chat",
        "no project",
        "general",
        "chat",
        "direct",
        "without project",
      ],
      title: QUICK_CHAT_PROJECT_NAME,
      description: "Start a quick chat without a project",
      icon: <MessageSquareIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await handleNewThread(scopeProjectRef(quickChatProject.environmentId, quickChatProject.id));
      },
    };
  }, [handleNewThread, quickChatProject]);

  const projectThreadItems = useMemo(
    () =>
      enumerateCommandPaletteItems([
        ...(noProjectThreadItem ? [noProjectThreadItem] : []),
        ...buildProjectActionItems({
          projects: pickerProjects,
          valuePrefix: "new-thread-in",
          searchTerms: (project) => {
            const group = projectGroupByTargetKey.get(`${project.environmentId}:${project.id}`);
            return (
              group?.memberProjects.flatMap((member) => [member.title, member.workspaceRoot]) ?? []
            );
          },
          icon: (project) => (
            <ProjectFavicon
              environmentId={project.environmentId}
              cwd={project.workspaceRoot}
              className={ITEM_ICON_CLASS}
            />
          ),
          titleTrailingContent: remoteProjectMarker,
          runProject: async (project) => {
            const group = projectGroupByTargetKey.get(`${project.environmentId}:${project.id}`);
            const contextualRefBelongsToGroup =
              contextualProjectRef !== null &&
              group?.memberProjectRefs.some(
                (projectRef) =>
                  projectRef.environmentId === contextualProjectRef.environmentId &&
                  projectRef.projectId === contextualProjectRef.projectId,
              );
            await handleNewThread(
              contextualRefBelongsToGroup
                ? contextualProjectRef
                : scopeProjectRef(project.environmentId, project.id),
            );
          },
        }),
      ]),
    [
      contextualProjectRef,
      handleNewThread,
      noProjectThreadItem,
      pickerProjects,
      projectGroupByTargetKey,
      remoteProjectMarker,
    ],
  );

  const allThreadItems = useMemo(
    () =>
      buildThreadActionItems({
        threads,
        ...(activeThreadId ? { activeThreadId } : {}),
        projectTitleById,
        sortOrder: clientSettings.sidebarThreadSortOrder,
        icon: <MessageSquareIcon className={ITEM_ICON_CLASS} />,
        renderLeadingContent: (thread) => <ThreadRowLeadingStatus thread={thread} />,
        renderTrailingContent: (thread) => <ThreadRowTrailingStatus thread={thread} />,
        getContentMatch: (thread) => {
          const match = threadContentMatchByKey.get(
            threadSearchMatchKey({
              environmentId: thread.environmentId,
              threadId: thread.id,
            }),
          );
          return match && (match.source === "user" || match.source === "assistant")
            ? {
                source: match.source,
                snippet: match.snippet,
                query: threadSearchQuery,
              }
            : undefined;
        },
        runThread: async (thread) => {
          await navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id)),
          });
        },
      }),
    [
      activeThreadId,
      clientSettings.sidebarThreadSortOrder,
      navigate,
      projectTitleById,
      threadContentMatchByKey,
      threadSearchQuery,
      threads,
    ],
  );
  const recentThreadItems = allThreadItems.slice(0, RECENT_THREAD_LIMIT);

  // Archived chats are not in the sidebar's list, so the match itself names them.
  const archivedThreadSearchItems = useMemo(
    () =>
      threadSearch.matches.flatMap((match): CommandPaletteActionItem[] =>
        match.archived === true && (match.source === "user" || match.source === "assistant")
          ? [
              {
                kind: "action",
                value: `archived-thread:${threadSearchMatchKey(match)}`,
                // The server already matched the query, which may be in a message
                // the snippet trims. Keep it for the palette's local filter.
                searchTerms: [match.threadTitle ?? "", match.snippet, threadSearchQuery],
                title: match.threadTitle ?? "Archived chat",
                description: "Archived · opening restores it to your list",
                icon: <ArchiveIcon className={ITEM_ICON_CLASS} />,
                threadContentMatch: {
                  source: match.source,
                  snippet: match.snippet,
                  query: threadSearchQuery,
                },
                // The chat view only shows threads in the list, so reading an
                // archived chat means restoring it. Archiving again reverses that.
                run: async () => {
                  const threadRef = scopeThreadRef(match.environmentId, match.threadId);
                  const restored = await unarchiveThread(threadRef);
                  if (restored._tag !== "Success") {
                    toastManager.add(
                      stackedThreadToast({
                        type: "error",
                        title: "Could not open this archived chat",
                        description: "It is still in Settings → Archive.",
                      }),
                    );
                    return;
                  }
                  await navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(threadRef),
                  });
                },
              },
            ]
          : [],
      ),
    [navigate, threadSearch.matches, threadSearchQuery, unarchiveThread],
  );

  const messagesHost = useMessagesHostIsMac();
  const settingsSearchItems = useMemo(
    () =>
      searchSettings(threadSearchQuery, undefined, {
        includeDesktopOnly: window.desktopBridge?.permissions !== undefined,
        includeMacHostOnly: messagesHost,
      }).map(
        (result): CommandPaletteActionItem => ({
          kind: "action",
          value: `setting:${result.tab}#${result.anchorId}`,
          // Every query word already matched the title, section or keywords.
          searchTerms: [result.title, result.section, result.tabLabel, threadSearchQuery],
          title: result.title,
          description: `Settings · ${result.tabLabel}`,
          icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
          run: async () => {
            await navigate({ to: result.tab, hash: result.anchorId });
          },
        }),
      ),
    [messagesHost, navigate, threadSearchQuery],
  );

  const sharedBackendPaletteItems = useMemo(
    () =>
      sharedBackendTargetEnvironmentId === null
        ? []
        : buildSharedBackendPaletteItems({
            settings: sharedBackendTargetConfig?.settings,
            snapshot: sharedBackendSnapshot,
            environmentLabel:
              primaryEnvironmentId !== null &&
              sharedBackendTargetEnvironmentId !== primaryEnvironmentId
                ? (environmentLabelById.get(sharedBackendTargetEnvironmentId) ?? null)
                : null,
            onSetChatMode: async (mode) => {
              toastSharedBackendResult(
                await sharedBackendCommands.setChatMode(mode),
                mode === "shared-backend"
                  ? "Switched to Shared Backend Mode"
                  : "Switched to Standard Chat Mode",
                "Couldn't switch Chat Mode",
              );
            },
            onSetConcurrency: async (maxActiveThreads) => {
              toastSharedBackendResult(
                await sharedBackendCommands.setConcurrency({ maxActiveThreads }),
                `Shared Backend concurrency set to ${maxActiveThreads}`,
                "Couldn't change Shared Backend concurrency",
              );
            },
            onRotatePools: async () => {
              toastSharedBackendResult(
                await sharedBackendCommands.rotatePool({}),
                "Rotating active Shared Backend pools",
                "Couldn't rotate Shared Backend pools",
              );
            },
          }),
    [
      environmentLabelById,
      primaryEnvironmentId,
      sharedBackendCommands,
      sharedBackendSnapshot,
      sharedBackendTargetConfig?.settings,
      sharedBackendTargetEnvironmentId,
    ],
  );

  // A live call's "End call" leads, ahead of everything else.
  const actionItems: Array<CommandPaletteActionItem | CommandPaletteSubmenuItem> = [
    ...agentCallItems,
    ...agentRenameItems,
    ...sharedBackendPaletteItems,
  ];

  if (projects.length > 0 || quickChatProject !== null) {
    const isCurrentQuickChat = currentProjectId !== null && isQuickChatProjectId(currentProjectId);
    const activeProjectTitle = isCurrentQuickChat
      ? QUICK_CHAT_PROJECT_NAME
      : (projectPickerEntries.find((entry) => entry.isPreferred)?.group.displayName ??
        (currentProjectId ? (projectTitleById.get(currentProjectId) ?? null) : null));

    if (activeProjectTitle) {
      actionItems.push({
        kind: "action",
        value: "action:new-thread",
        searchTerms: [
          "new thread",
          "chat",
          "create",
          "draft",
          ...(isCurrentQuickChat ? ["quick chat", "no project"] : []),
        ],
        title: isCurrentQuickChat ? (
          <>
            New quick chat (<span className="font-semibold">{QUICK_CHAT_PROJECT_NAME}</span>)
          </>
        ) : (
          <>
            New thread in <span className="font-semibold">{activeProjectTitle}</span>
          </>
        ),
        icon: <SquarePenIcon className={ITEM_ICON_CLASS} />,
        shortcutCommand: "chat.newLocal",
        run: async () => {
          if (isCurrentQuickChat && quickChatProject) {
            await handleNewThread(
              scopeProjectRef(quickChatProject.environmentId, quickChatProject.id),
            );
            return;
          }
          await startNewThreadFromContext({
            activeDraftThread,
            activeThread: activeThread ?? undefined,
            defaultProjectRef,
            handleNewThread,
          });
        },
      });
    }

    if (projectThreadItems.length > 0) {
      actionItems.push({
        kind: "submenu",
        value: "action:new-thread-in",
        searchTerms: [
          "new thread",
          "project",
          "pick",
          "choose",
          "select",
          "no project",
          "quick chat",
        ],
        title: "New thread in...",
        icon: <SquarePenIcon className={ITEM_ICON_CLASS} />,
        addonIcon: <SquarePenIcon className={ADDON_ICON_CLASS} />,
        groups: [{ value: "projects", label: "Projects", items: projectThreadItems }],
      });
    }
  }

  if (activeThread && activeThread.archivedAt === null) {
    const activeRef = scopeThreadRef(activeThread.environmentId, activeThread.id);
    const activeShell =
      threads.find(
        (candidate) =>
          candidate.environmentId === activeThread.environmentId &&
          candidate.id === activeThread.id,
      ) ?? null;
    const nowDate = new Date();
    const nowIso = nowDate.toISOString();

    if (activeShell && readEnvironmentSupportsSettlement(activeThread.environmentId)) {
      if (
        effectiveSettled(activeShell, {
          now: nowIso,
          autoSettleAfterDays: clientSettings.sidebarAutoSettleAfterDays,
        })
      ) {
        actionItems.push({
          kind: "action",
          value: "action:unsettle-active-thread",
          searchTerms: ["unsettle", "un-settle", "reopen", "active", "thread"],
          title: "Un-settle thread",
          icon: <RotateCcwIcon className={ITEM_ICON_CLASS} />,
          run: async () => {
            const result = await unsettleThread(activeRef);
            if (result._tag === "Success") {
              toastManager.add(
                stackedThreadToast({
                  type: "info",
                  title: "Thread moved back to active",
                }),
              );
            }
          },
        });
      } else if (canSettle(activeShell, { now: nowIso })) {
        actionItems.push({
          kind: "action",
          value: "action:settle-active-thread",
          searchTerms: ["settle", "done", "finish", "dismiss", "thread"],
          title: "Settle thread",
          icon: <CheckIcon className={ITEM_ICON_CLASS} />,
          run: async () => {
            const result = await settleThread(activeRef);
            if (result._tag === "Success") {
              toastManager.add(
                stackedThreadToast({
                  type: "info",
                  title: "Thread settled",
                }),
              );
            }
          },
        });
      }
    }

    if (activeShell && readEnvironmentSupportsSnooze(activeThread.environmentId)) {
      if (effectiveSnoozed(activeShell, { now: nowIso })) {
        actionItems.push({
          kind: "action",
          value: "action:unsnooze-active-thread",
          searchTerms: ["unsnooze", "wake", "snooze", "thread"],
          title: "Wake snoozed thread",
          icon: <AlarmClockIcon className={ITEM_ICON_CLASS} />,
          run: async () => {
            const result = await unsnoozeThread(activeRef);
            if (result._tag === "Success") {
              toastManager.add(
                stackedThreadToast({
                  type: "info",
                  title: "Thread woken",
                }),
              );
            }
          },
        });
      } else if (canSnooze(activeShell, { now: nowIso })) {
        const presets = resolveSnoozePresets(nowDate);
        actionItems.push({
          kind: "submenu",
          value: "action:snooze-active-thread",
          searchTerms: ["snooze", "remind", "later", "hide", "thread"],
          title: "Snooze thread...",
          icon: <AlarmClockIcon className={ITEM_ICON_CLASS} />,
          addonIcon: <AlarmClockIcon className={ADDON_ICON_CLASS} />,
          groups: [
            {
              value: "snooze-presets",
              label: "Snooze until",
              items: presets.map((preset) => ({
                kind: "action" as const,
                value: `snooze:${preset.id}`,
                searchTerms: ["snooze", preset.label.toLowerCase(), preset.whenLabel.toLowerCase()],
                title: preset.label,
                description: preset.whenLabel,
                icon: <AlarmClockIcon className={ITEM_ICON_CLASS} />,
                run: async () => {
                  const result = await snoozeThread(activeRef, preset.snoozedUntil);
                  if (result._tag === "Success") {
                    const untilLabel = snoozeWakeDescription(preset.snoozedUntil, new Date());
                    toastManager.add(
                      stackedThreadToast({
                        type: "info",
                        title: untilLabel ? `Snoozed until ${untilLabel}` : "Thread snoozed",
                      }),
                    );
                  }
                },
              })),
            },
          ],
        });
      }
    }
  }

  actionItems.push({
    kind: "action",
    value: "action:open-code-ide",
    searchTerms: ["code", "ide", "editor", "explorer", "debug", "git blame", "autocomplete"],
    title: "Open Code IDE",
    disabled: (!activeThread && !activeDraftThread) || currentProjectId === null,
    icon: <Code2Icon className={ITEM_ICON_CLASS} />,
    run: async () => {
      const targetRef = activeThread
        ? scopeThreadRef(activeThread.environmentId, activeThread.id)
        : activeDraftThread
          ? scopeThreadRef(activeDraftThread.environmentId, activeDraftThread.threadId)
          : null;
      if (!targetRef) return;
      useRightPanelStore.getState().open(targetRef, "code");
    },
  });

  actionItems.push({
    kind: "action",
    value: "action:open-simulator",
    searchTerms: [
      "simulator",
      "emulator",
      "ios",
      "android",
      "iphone",
      "ipad",
      "pixel",
      "device",
      "mobile preview",
    ],
    title: "Open Simulator",
    disabled: !activeThread && !activeDraftThread,
    icon: <SmartphoneIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      const targetRef = activeThread
        ? scopeThreadRef(activeThread.environmentId, activeThread.id)
        : activeDraftThread
          ? scopeThreadRef(activeDraftThread.environmentId, activeDraftThread.threadId)
          : null;
      if (!targetRef) return;
      useRightPanelStore.getState().open(targetRef, "simulator");
    },
  });

  actionItems.push({
    kind: "action",
    value: "action:open-file-picker",
    searchTerms: ["go to file", "open file", "file picker", "find file", "quick open"],
    title: "Go to file",
    icon: <FileSearchIcon className={ITEM_ICON_CLASS} />,
    keepOpen: true,
    shortcutCommand: "filePicker.toggle",
    run: async () => {
      openOverlayMode("files");
    },
  });

  if (hasChatLocalSearchTarget) {
    actionItems.push({
      kind: "action",
      value: "action:find-in-chat",
      searchTerms: ["find", "search chat", "find in chat", "fuzzy", "markdown", "local search"],
      title: "Find in chat",
      icon: <SearchIcon className={ITEM_ICON_CLASS} />,
      shortcutCommand: "chat.find",
      run: async () => {
        // Wait one animation frame after the palette closes so inert/modal overlays clear first.
        requestAnimationFrame(() => {
          openActiveChatLocalSearch();
        });
      },
    });
  }

  actionItems.push({
    kind: "action",
    value: "action:search-project-contents",
    searchTerms: ["search project", "find in files", "grep", "content search", "text search"],
    title: "Search project contents",
    icon: <TextSearchIcon className={ITEM_ICON_CLASS} />,
    keepOpen: true,
    shortcutCommand: "projectSearch.toggle",
    run: async () => {
      openOverlayMode("content");
    },
  });

  actionItems.push({
    kind: "action",
    value: "action:add-project",
    searchTerms: [
      "add project",
      "folder",
      "directory",
      "browse",
      "clone",
      "remote",
      "repository",
      "repo",
      "git",
      "github",
      "gitlab",
      "bitbucket",
      "azure",
      "devops",
      "url",
      "environment",
    ],
    title: "Add project",
    disabled: defaultAddProjectEnvironmentId === null,
    icon: <FolderPlusIcon className={ITEM_ICON_CLASS} />,
    keepOpen: true,
    run: async () => {
      openAddProjectFlow();
    },
  });

  if (wslAddProjectEnvironmentOption) {
    actionItems.push({
      kind: "action",
      value: "action:add-project:wsl-folder",
      searchTerms: ["add project", "open", "wsl", "linux", "folder", "directory"],
      title: "Open WSL folder",
      description: wslAddProjectEnvironmentOption.label,
      icon: <FolderPlusIcon className={ITEM_ICON_CLASS} />,
      keepOpen: true,
      run: async () => {
        await startAddProjectBrowse(wslAddProjectEnvironmentOption.environmentId);
      },
    });
  }

  actionItems.push({
    kind: "submenu",
    value: "action:color-theme",
    searchTerms: [
      "theme",
      "color theme",
      "appearance",
      "dark",
      "light",
      "high contrast",
      ...COLOR_THEMES.map((theme) => theme.label.toLowerCase()),
    ],
    title: "Change theme...",
    icon: <PaletteIcon className={ITEM_ICON_CLASS} />,
    addonIcon: <PaletteIcon className={ADDON_ICON_CLASS} />,
    groups: THEME_CHOICE_GROUPS.map((group) => ({
      value: `theme-${group.label}`,
      label: group.label,
      items: group.choices.map((option) => ({
        kind: "action" as const,
        value: `theme:${option.value}`,
        searchTerms: [option.label.toLowerCase(), themeChoiceLabel(option.value).toLowerCase()],
        title: group.label === "Solla" ? themeChoiceLabel(option.value) : option.label,
        ...(option.value === themeChoice ? { description: "Current theme" } : {}),
        icon: <PaletteIcon className={ITEM_ICON_CLASS} />,
        run: async () => {
          setThemeChoice(option.value);
        },
      })),
    })),
  });

  actionItems.push({
    kind: "action",
    value: "action:settings",
    searchTerms: ["settings", "preferences", "configuration", "keybindings"],
    title: "Open settings",
    icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      await navigate({ to: "/settings" });
    },
  });

  actionItems.push({
    kind: "action",
    value: "action:welcome-tour",
    searchTerms: ["welcome tour", "tutorial", "help", "how to use", "getting started"],
    title: "Replay the welcome tour",
    icon: <CircleHelpIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      openWelcomeTourReplay();
    },
  });

  actionItems.push({
    kind: "action",
    value: "action:saved-passwords",
    searchTerms: [
      "credentials",
      "saved passwords",
      "login",
      "username",
      "sign in",
      "autofill",
      "pin",
      "code",
    ],
    title: "Saved passwords and PINs",
    icon: <KeyRoundIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      await navigate({ to: "/settings/credentials" });
    },
  });

  actionItems.push({
    kind: "action",
    value: "action:devices",
    searchTerms: [
      "devices",
      "simulator",
      "ios simulator",
      "iphone",
      "ipad",
      "android emulator",
      "emulator",
      "pixel",
    ],
    title: "Simulators and emulators",
    icon: <SmartphoneIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      await navigate({ to: "/settings/devices" });
    },
  });

  actionItems.push({
    kind: "action",
    value: "action:manage-projects",
    searchTerms: [
      "projects",
      "manage projects",
      "rename project",
      "delete project",
      "remove project",
      "token usage",
      "tokens",
      "spend",
      "cost",
      "storage",
      "disk space",
    ],
    title: "Manage projects",
    icon: <FoldersIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      await navigate({ to: "/settings/projects" });
    },
  });

  const rootGroups = buildRootGroups({ actionItems, recentThreadItems });

  return {
    projectSearchItems,
    projectThreadItems,
    allThreadItems,
    archivedThreadSearchItems,
    settingsSearchItems,
    rootGroups,
    isThreadSearchPending: threadSearch.isPending,
  };
}
