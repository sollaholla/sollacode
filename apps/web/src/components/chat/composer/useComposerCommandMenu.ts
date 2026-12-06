import type {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInteractionMode,
  ScopedThreadRef,
  ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import {
  isBuiltInProject,
  isStorageCleanupProject,
} from "@t3tools/client-runtime/state/project-statistics";
import { searchComposerResources } from "@t3tools/shared/composerReferenceSearch";
import {
  serializeComposerFileLink,
  serializeComposerReferenceLink,
} from "@t3tools/shared/composerTrigger";
import { isOrchestratorProjectId } from "@t3tools/shared/orchestratorIds";
import { searchSollaFeatureMentions } from "@t3tools/shared/sollaFeatureMentions";
import { searchSollaToolMentions } from "@t3tools/shared/sollaToolMentions";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type ComposerTrigger, detectComposerTrigger } from "../../../composer-logic";
import { useComposerPathSearch } from "../../../lib/composerPathSearchState";
import { basenameOfPath } from "../../../pierre-icons";
import { useThreadPreviewState } from "../../../previewStateStore";
import { formatProviderSkillDisplayName } from "../../../providerSkillPresentation";
import { searchProviderSkills } from "../../../providerSkillSearch";
import { useProjectsWhen, useThreadShellsWhen } from "../../../state/entities";
import { useEnvironmentsWhen } from "../../../state/environments";
import { useEnvironmentQuery } from "../../../state/query";
import { threadArtifactEnvironment } from "../../../state/threadArtifacts";
import { threadEnvironment } from "../../../state/threads";
import { useAtomCommand } from "../../../state/use-atom-command";
import type { ComposerCommandItem } from "../ComposerCommandMenu";
import { resolveComposerMenuActiveItemId } from "../composerMenuHighlight";
import {
  formatEnvironmentPlatformOs,
  formatEnvironmentReferenceDetail,
  orderComposerMentionItems,
  searchComposerReferenceChats,
  searchComposerReferenceEnvironments,
  searchComposerReferenceProjects,
} from "../composerReferenceSearch";
import { searchSlashCommandItems } from "../composerSlashCommandSearch";
import { type ComposerSnapshot, extendReplacementRangeForTrailingSpace } from "./composerTypes";

export interface UseComposerCommandMenuParams {
  composerTrigger: ComposerTrigger | null;
  environmentId: EnvironmentId;
  gitCwd: string | null;
  isServerThread: boolean;
  activeThreadId: ThreadId | null;
  routeThreadRef: ScopedThreadRef;
  rightPanelThreadRef: ScopedThreadRef | null;
  selectedProvider: ProviderDriverKind;
  selectedProviderStatus: ServerProvider | null;
  readComposerSnapshot: () => ComposerSnapshot;
  applyPromptReplacement: (
    rangeStart: number,
    rangeEnd: number,
    replacement: string,
    options?: { expectedText?: string; focusEditorAfterReplace?: boolean },
  ) => boolean;
  handleInteractionModeChange: (mode: ProviderInteractionMode) => void;
  onOpenModelPicker: () => void;
  onOpenNoSlopDialog: (initialRole: string) => void;
}

export interface UseComposerCommandMenuResult {
  composerTriggerKind: ComposerTrigger["kind"] | null;
  composerMenuItems: ComposerCommandItem[];
  composerMenuOpen: boolean;
  activeComposerMenuItem: ComposerCommandItem | null;
  isComposerMenuLoading: boolean;
  composerMenuEmptyState: string;
  composerMenuOpenRef: React.RefObject<boolean>;
  composerMenuItemsRef: React.RefObject<ComposerCommandItem[]>;
  activeComposerMenuItemRef: React.RefObject<ComposerCommandItem | null>;
  clearComposerHighlightedItem: () => void;
  resolveActiveComposerTrigger: () => {
    snapshot: { value: string; cursor: number; expandedCursor: number };
    trigger: ComposerTrigger | null;
  };
  onSelectComposerItem: (item: ComposerCommandItem) => void;
  onComposerMenuItemHighlighted: (itemId: string | null) => void;
  nudgeComposerMenuHighlight: (key: "ArrowDown" | "ArrowUp") => void;
}

export function useComposerCommandMenu(
  params: UseComposerCommandMenuParams,
): UseComposerCommandMenuResult {
  const {
    composerTrigger,
    environmentId,
    gitCwd,
    isServerThread,
    activeThreadId,
    routeThreadRef,
    rightPanelThreadRef,
    selectedProvider,
    selectedProviderStatus,
    readComposerSnapshot,
    applyPromptReplacement,
    handleInteractionModeChange,
    onOpenModelPicker,
    onOpenNoSlopDialog,
  } = params;

  const refreshThreadPlanCommand = useAtomCommand(threadEnvironment.refreshPlan, "plan refresh");

  const [composerHighlightedItemId, setComposerHighlightedItemId] = useState<string | null>(null);
  const [composerHighlightedSearchKey, setComposerHighlightedSearchKey] = useState<string | null>(
    null,
  );

  const composerSelectLockRef = useRef(false);
  const composerMenuOpenRef = useRef(false);
  const composerMenuItemsRef = useRef<ComposerCommandItem[]>([]);
  const activeComposerMenuItemRef = useRef<ComposerCommandItem | null>(null);

  const clearComposerHighlightedItem = useCallback(() => {
    setComposerHighlightedItemId(null);
  }, []);

  // ------------------------------------------------------------------
  // Derived: composer trigger / menu
  // ------------------------------------------------------------------
  const composerTriggerKind = composerTrigger?.kind ?? null;
  const pathTriggerQuery = composerTrigger?.kind === "path" ? composerTrigger.query : "";
  const isPathTrigger = composerTriggerKind === "path";
  const workspaceEntries = useComposerPathSearch({
    environmentId,
    cwd: isPathTrigger ? gitCwd : null,
    query: isPathTrigger ? pathTriggerQuery : null,
  });

  // Chats, projects, and environments for the `@` menu; read only while it is open.
  const referenceThreads = useThreadShellsWhen(isPathTrigger);
  const referenceProjects = useProjectsWhen(isPathTrigger);
  const referenceEnvironments = useEnvironmentsWhen(isPathTrigger);
  const activeServerThreadId = isServerThread ? activeThreadId : null;
  const referenceMenuItems = useMemo<{
    chats: ReadonlyArray<{ readonly item: ComposerCommandItem; readonly rank: number }>;
    projects: ReadonlyArray<{ readonly item: ComposerCommandItem; readonly rank: number }>;
    environments: ReadonlyArray<{ readonly item: ComposerCommandItem; readonly rank: number }>;
  }>(() => {
    if (!isPathTrigger) return { chats: [], projects: [], environments: [] };
    const projectByKey = new Map(
      referenceProjects.map((project) => [`${project.environmentId}:${project.id}`, project]),
    );
    // A mention of something in this chat's own environment needs no
    // environmentId; one on another computer carries it.
    const referenceEnvironment = (candidateEnvironmentId: EnvironmentId) =>
      candidateEnvironmentId === environmentId ? null : candidateEnvironmentId;
    const chats = searchComposerReferenceChats({
      chats: referenceThreads,
      query: pathTriggerQuery,
      currentThread: activeServerThreadId ? { environmentId, id: activeServerThreadId } : null,
      // The Orchestrator and Storage cleanup have their own places; agent
      // chats stay, since another chat can ask an agent's chat.
      isHiddenProject: (projectEnvironmentId, projectId) => {
        const project = projectByKey.get(`${projectEnvironmentId}:${projectId}`);
        return project
          ? isOrchestratorProjectId(project.id) || isStorageCleanupProject(project)
          : false;
      },
    });
    const projects = searchComposerReferenceProjects({
      projects: referenceProjects.filter((project) => !isBuiltInProject(project)),
      query: pathTriggerQuery,
    });
    const environments = searchComposerReferenceEnvironments({
      environments: referenceEnvironments.map((env) => {
        const os = formatEnvironmentPlatformOs(env.serverConfig?.environment.platform.os);
        const isCurrent = env.environmentId === environmentId;
        return {
          id: env.environmentId,
          label: env.label,
          aliases: [...(os ? [os] : []), ...(isCurrent ? ["this computer", "local"] : [])],
          isCurrent,
          isConnected: env.connection.phase === "connected",
          env,
        };
      }),
      query: pathTriggerQuery,
    });
    return {
      chats: chats.map(({ candidate: thread, rank }) => ({
        rank,
        item: {
          id: `chat:${thread.environmentId}:${thread.id}`,
          type: "chat",
          reference: {
            kind: "chat",
            id: thread.id,
            environmentId: referenceEnvironment(thread.environmentId),
          },
          label: thread.title,
          description: projectByKey.get(`${thread.environmentId}:${thread.projectId}`)?.title ?? "",
        },
      })),
      projects: projects.map(({ candidate: project, rank }) => ({
        rank,
        item: {
          id: `project:${project.environmentId}:${project.id}`,
          type: "project",
          reference: {
            kind: "project",
            id: project.id,
            environmentId: referenceEnvironment(project.environmentId),
          },
          label: project.title,
          description: project.workspaceRoot,
        },
      })),
      environments: environments.map(({ candidate: { env }, rank }) => ({
        rank,
        item: {
          id: `environment:${env.environmentId}`,
          type: "environment",
          reference: {
            kind: "environment",
            id: env.environmentId,
            environmentId: null,
          },
          label: env.label,
          description: formatEnvironmentReferenceDetail({
            isCurrent: env.environmentId === environmentId,
            platformOs: env.serverConfig?.environment.platform.os,
            phase: env.connection.phase,
          }),
        },
      })),
    };
  }, [
    activeServerThreadId,
    environmentId,
    isPathTrigger,
    pathTriggerQuery,
    referenceEnvironments,
    referenceProjects,
    referenceThreads,
  ]);

  const sollaToolCatalog = referenceEnvironments.find((env) => env.environmentId === environmentId)
    ?.serverConfig?.sollaToolMentions;
  const resourceThreadRef = isPathTrigger && activeServerThreadId ? routeThreadRef : null;
  const artifactList = useEnvironmentQuery(
    resourceThreadRef
      ? threadArtifactEnvironment.list({
          environmentId: resourceThreadRef.environmentId,
          input: { threadId: resourceThreadRef.threadId, includeArchived: true },
        })
      : null,
  ).data;
  const mentionPreviewSessions = useThreadPreviewState(
    resourceThreadRef ? (rightPanelThreadRef ?? resourceThreadRef) : null,
  ).sessions;

  const composerMenuItems = useMemo<ComposerCommandItem[]>(() => {
    if (!composerTrigger) return [];
    if (composerTrigger.kind === "path") {
      const fileItems: ComposerCommandItem[] = workspaceEntries.entries.map((entry) => ({
        id: `path:${entry.kind}:${entry.path}`,
        type: "path",
        path: entry.path,
        pathKind: entry.kind,
        label: basenameOfPath(entry.path),
        description: entry.path.slice(0, Math.max(0, entry.path.lastIndexOf("/"))),
      }));
      const features = searchSollaFeatureMentions(composerTrigger.query);
      const tools = searchSollaToolMentions(sollaToolCatalog, composerTrigger.query);
      const resources = resourceThreadRef
        ? searchComposerResources({
            query: composerTrigger.query,
            artifacts: artifactList?.artifacts ?? [],
            tabs: Object.values(mentionPreviewSessions),
          })
        : {};
      const mentions = orderComposerMentionItems({
        ...resources,
        query: composerTrigger.query,
        chats: referenceMenuItems.chats,
        projects: referenceMenuItems.projects,
        environments: referenceMenuItems.environments,
        files: fileItems,
      });
      return composerTrigger.query
        ? [...features, ...tools, ...mentions]
        : [...mentions, ...features, ...tools];
    }
    if (composerTrigger.kind === "slash-command") {
      const builtInSlashCommandItems = [
        {
          id: "slash:model",
          type: "slash-command",
          command: "model",
          label: "/model",
          description: "Switch response model for this thread",
        },
        {
          id: "slash:plan",
          type: "slash-command",
          command: "plan",
          label: "/plan",
          description: "Switch this thread into plan mode",
        },
        {
          id: "slash:default",
          type: "slash-command",
          command: "default",
          label: "/default",
          description: "Switch this thread back to normal build mode",
        },
        {
          id: "slash:refresh-plan",
          type: "slash-command",
          command: "refresh-plan",
          label: "/refresh-plan",
          description: "Re-read the conversation and update the task list",
        },
        {
          id: "slash:action",
          type: "slash-command",
          command: "action",
          label: "/action",
          description:
            "Ask the agent to set up a project action, e.g. /action start the dev server",
        },
        {
          id: "slash:sidechat",
          type: "slash-command",
          command: "sidechat",
          label: "/sidechat",
          description: "Ask the agent to create a side chat for a task",
        },
        {
          id: "slash:noslop",
          type: "slash-command",
          command: "noslop",
          label: "/noslop",
          description:
            "Configure reviewer role and target for an autonomous perfectionist audit until grade A",
        },
      ] satisfies ReadonlyArray<Extract<ComposerCommandItem, { type: "slash-command" }>>;
      const providerSlashCommandItems = (selectedProviderStatus?.slashCommands ?? [])
        .filter((command) => command.name.toLowerCase() !== "sidechat")
        .map((command) => ({
          id: `provider-slash-command:${selectedProvider}:${command.name}`,
          type: "provider-slash-command" as const,
          provider: selectedProvider,
          command,
          label: `/${command.name}`,
          description: command.description ?? command.input?.hint ?? "Run provider command",
        }));
      const query = composerTrigger.query.trim().toLowerCase();
      const slashCommandItems = [...builtInSlashCommandItems, ...providerSlashCommandItems];
      if (!query) {
        return slashCommandItems;
      }
      return searchSlashCommandItems(slashCommandItems, query);
    }
    if (composerTrigger.kind === "skill") {
      return searchProviderSkills(selectedProviderStatus?.skills ?? [], composerTrigger.query).map(
        (skill) => ({
          id: `skill:${selectedProvider}:${skill.name}`,
          type: "skill" as const,
          provider: selectedProvider,
          skill,
          label: formatProviderSkillDisplayName(skill),
          description:
            skill.shortDescription ??
            skill.description ??
            (skill.scope ? `${skill.scope} skill` : "Run provider skill"),
        }),
      );
    }
    return [];
  }, [
    composerTrigger,
    referenceMenuItems,
    sollaToolCatalog,
    artifactList,
    mentionPreviewSessions,
    resourceThreadRef,
    selectedProvider,
    selectedProviderStatus,
    workspaceEntries.entries,
  ]);

  const composerMenuOpen = Boolean(composerTrigger);
  const composerMenuSearchKey = composerTrigger
    ? `${composerTrigger.kind}:${composerTrigger.query.trim().toLowerCase()}`
    : null;
  const activeComposerMenuItem = useMemo(() => {
    const activeItemId = resolveComposerMenuActiveItemId({
      items: composerMenuItems,
      highlightedItemId: composerHighlightedItemId,
      currentSearchKey: composerMenuSearchKey,
      highlightedSearchKey: composerHighlightedSearchKey,
    });
    return composerMenuItems.find((item) => item.id === activeItemId) ?? null;
  }, [
    composerHighlightedItemId,
    composerHighlightedSearchKey,
    composerMenuItems,
    composerMenuSearchKey,
  ]);

  useLayoutEffect(() => {
    composerMenuOpenRef.current = composerMenuOpen;
    composerMenuItemsRef.current = composerMenuItems;
    activeComposerMenuItemRef.current = activeComposerMenuItem;
  }, [activeComposerMenuItem, composerMenuItems, composerMenuOpen]);

  const isComposerMenuLoading =
    composerTriggerKind === "path" && pathTriggerQuery.length > 0 && workspaceEntries.isPending;
  const composerMenuEmptyState = useMemo(() => {
    if (composerTriggerKind === "skill") {
      return "No skills found. Try / to browse provider commands.";
    }
    return composerTriggerKind === "path"
      ? "No matching chats, projects, files or folders."
      : "No matching command.";
  }, [composerTriggerKind]);

  // ------------------------------------------------------------------
  // Composer menu highlight sync
  // ------------------------------------------------------------------
  useEffect(() => {
    if (!composerMenuOpen) {
      setComposerHighlightedItemId(null);
      setComposerHighlightedSearchKey(null);
      return;
    }
    const nextActiveItemId = resolveComposerMenuActiveItemId({
      items: composerMenuItems,
      highlightedItemId: composerHighlightedItemId,
      currentSearchKey: composerMenuSearchKey,
      highlightedSearchKey: composerHighlightedSearchKey,
    });
    setComposerHighlightedItemId((existing) =>
      existing === nextActiveItemId ? existing : nextActiveItemId,
    );
    setComposerHighlightedSearchKey((existing) =>
      existing === composerMenuSearchKey ? existing : composerMenuSearchKey,
    );
  }, [
    composerHighlightedItemId,
    composerHighlightedSearchKey,
    composerMenuItems,
    composerMenuOpen,
    composerMenuSearchKey,
  ]);

  const resolveActiveComposerTrigger = useCallback((): {
    snapshot: { value: string; cursor: number; expandedCursor: number };
    trigger: ComposerTrigger | null;
  } => {
    const snapshot = readComposerSnapshot();
    return {
      snapshot,
      trigger: detectComposerTrigger(snapshot.value, snapshot.expandedCursor),
    };
  }, [readComposerSnapshot]);

  const onSelectComposerItem = useCallback(
    (item: ComposerCommandItem) => {
      if (composerSelectLockRef.current) return;
      composerSelectLockRef.current = true;
      window.requestAnimationFrame(() => {
        composerSelectLockRef.current = false;
      });
      const { snapshot, trigger } = resolveActiveComposerTrigger();
      if (!trigger) return;
      if (
        item.type === "path" ||
        item.type === "chat" ||
        item.type === "project" ||
        item.type === "environment" ||
        item.type === "artifact" ||
        item.type === "tab" ||
        item.type === "solla-tool" ||
        item.type === "solla-feature"
      ) {
        const replacement = `${
          item.type === "path"
            ? serializeComposerFileLink(item.path)
            : item.type === "solla-tool" || item.type === "solla-feature"
              ? item.label
              : serializeComposerReferenceLink(item.label, item.reference)
        } `;
        const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
          snapshot.value,
          trigger.rangeEnd,
          replacement,
        );
        const applied = applyPromptReplacement(
          trigger.rangeStart,
          replacementRangeEnd,
          replacement,
          { expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd) },
        );
        if (applied) {
          setComposerHighlightedItemId(null);
        }
        return;
      }
      if (item.type === "slash-command") {
        if (item.command === "model") {
          const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
            expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
            focusEditorAfterReplace: false,
          });
          if (applied) {
            setComposerHighlightedItemId(null);
            onOpenModelPicker();
          }
          return;
        }
        if (item.command === "action" || item.command === "sidechat") {
          const applied = applyPromptReplacement(
            trigger.rangeStart,
            trigger.rangeEnd,
            `/${item.command} `,
            { expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd) },
          );
          if (applied) {
            setComposerHighlightedItemId(null);
          }
          return;
        }
        if (item.command === "noslop") {
          const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
            expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
            focusEditorAfterReplace: false,
          });
          if (applied) {
            setComposerHighlightedItemId(null);
            onOpenNoSlopDialog("");
          }
          return;
        }
        if (item.command === "refresh-plan") {
          // Performs the action directly — no message is sent and the turn is
          // untouched. Handled before the mode-change fall-through below, which
          // would otherwise read any unknown command as "default" and quietly
          // switch the thread out of its current mode.
          if (activeThreadId) {
            void refreshThreadPlanCommand({ environmentId, input: { threadId: activeThreadId } });
          }
          const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
            expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
          });
          if (applied) {
            setComposerHighlightedItemId(null);
          }
          return;
        }
        void handleInteractionModeChange(item.command === "plan" ? "plan" : "default");
        const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
          expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
        });
        if (applied) {
          setComposerHighlightedItemId(null);
        }
        return;
      }
      if (item.type === "provider-slash-command") {
        const replacement = `/${item.command.name} `;
        const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
          snapshot.value,
          trigger.rangeEnd,
          replacement,
        );
        const applied = applyPromptReplacement(
          trigger.rangeStart,
          replacementRangeEnd,
          replacement,
          { expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd) },
        );
        if (applied) {
          setComposerHighlightedItemId(null);
        }
        return;
      }
      if (item.type === "skill") {
        const replacement = `$${item.skill.name} `;
        const replacementRangeEnd = extendReplacementRangeForTrailingSpace(
          snapshot.value,
          trigger.rangeEnd,
          replacement,
        );
        const applied = applyPromptReplacement(
          trigger.rangeStart,
          replacementRangeEnd,
          replacement,
          { expectedText: snapshot.value.slice(trigger.rangeStart, replacementRangeEnd) },
        );
        if (applied) {
          setComposerHighlightedItemId(null);
        }
        return;
      }
    },
    [
      activeThreadId,
      applyPromptReplacement,
      environmentId,
      handleInteractionModeChange,
      onOpenModelPicker,
      onOpenNoSlopDialog,
      refreshThreadPlanCommand,
      resolveActiveComposerTrigger,
    ],
  );

  const onComposerMenuItemHighlighted = useCallback(
    (itemId: string | null) => {
      setComposerHighlightedItemId(itemId);
      setComposerHighlightedSearchKey(composerMenuSearchKey);
    },
    [composerMenuSearchKey],
  );

  const nudgeComposerMenuHighlight = useCallback(
    (key: "ArrowDown" | "ArrowUp") => {
      if (composerMenuItems.length === 0) return;
      const highlightedIndex = composerMenuItems.findIndex(
        (item) => item.id === composerHighlightedItemId,
      );
      const normalizedIndex =
        highlightedIndex >= 0 ? highlightedIndex : key === "ArrowDown" ? -1 : 0;
      const offset = key === "ArrowDown" ? 1 : -1;
      const nextIndex =
        (normalizedIndex + offset + composerMenuItems.length) % composerMenuItems.length;
      const nextItem = composerMenuItems[nextIndex];
      setComposerHighlightedItemId(nextItem?.id ?? null);
    },
    [composerHighlightedItemId, composerMenuItems],
  );

  return {
    composerTriggerKind,
    composerMenuItems,
    composerMenuOpen,
    activeComposerMenuItem,
    isComposerMenuLoading,
    composerMenuEmptyState,
    composerMenuOpenRef,
    composerMenuItemsRef,
    activeComposerMenuItemRef,
    clearComposerHighlightedItem,
    resolveActiveComposerTrigger,
    onSelectComposerItem,
    onComposerMenuItemHighlighted,
    nudgeComposerMenuHighlight,
  };
}
