import {
  isBuiltInProject,
  isStorageCleanupProject,
} from "@t3tools/client-runtime/state/project-statistics";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type {
  EnvironmentId,
  OrchestrationThreadShell,
  ProviderInteractionMode,
  ServerConfig as T3ServerConfig,
  ThreadId,
} from "@t3tools/contracts";
import {
  formatEnvironmentPlatformOs,
  formatEnvironmentReferenceDetail,
  orderComposerMentionItems,
  searchComposerReferenceChats,
  searchComposerReferenceEnvironments,
  searchComposerReferenceProjects,
  searchComposerResources,
} from "@t3tools/shared/composerReferenceSearch";
import {
  detectComposerTrigger,
  replaceTextRange,
  serializeComposerFileLink,
  serializeComposerReferenceLink,
  type ComposerTrigger,
} from "@t3tools/shared/composerTrigger";
import { isOrchestratorProjectId } from "@t3tools/shared/orchestratorIds";
import {
  insertRankedSearchResult,
  normalizeSearchQuery,
  scoreQueryMatch,
} from "@t3tools/shared/searchRanking";
import { searchSollaFeatureMentions } from "@t3tools/shared/sollaFeatureMentions";
import { searchSollaToolMentions } from "@t3tools/shared/sollaToolMentions";
import { useCallback, useEffect, useMemo, useState } from "react";

import type { ComposerEditorSelection } from "../../components/ComposerEditor";
import { useProjectsWhen, useThreadShellsWhen } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { previewEnvironment } from "../../state/preview";
import { useEnvironmentQuery } from "../../state/query";
import { threadArtifactEnvironment } from "../../state/threadArtifacts";
import { useComposerPathSearch } from "../../state/use-composer-path-search";
import type { ComposerCommandItem } from "./ComposerCommandPopover";

type ServerProviderStatus = T3ServerConfig["providers"][number];
type ComposerEnvironmentEntry = ReturnType<typeof useEnvironments>["environments"][number];

const BUILT_IN_SLASH_COMMANDS = [
  {
    id: "cmd:model",
    type: "slash-command" as const,
    command: "model",
    label: "/model",
    description: "Switch model",
  },
  {
    id: "cmd:plan",
    type: "slash-command" as const,
    command: "plan",
    label: "/plan",
    description: "Switch to plan mode",
  },
  {
    id: "cmd:default",
    type: "slash-command" as const,
    command: "default",
    label: "/default",
    description: "Switch to default mode",
  },
  {
    id: "cmd:sidechat",
    type: "slash-command" as const,
    command: "sidechat",
    label: "/sidechat",
    description: "Ask the agent to create a side chat for a task",
  },
  {
    id: "cmd:noslop",
    type: "slash-command" as const,
    command: "noslop",
    label: "/noslop",
    description: "Configure role and target for audit until grade A",
  },
] as const;

export function buildComposerCommandItems(input: {
  readonly composerTrigger: ComposerTrigger | null;
  readonly environmentId: EnvironmentId;
  readonly selectedThreadId: ThreadId;
  readonly selectedProviderStatus: ServerProviderStatus | null;
  readonly sollaToolMentions: T3ServerConfig["sollaToolMentions"] | undefined;
  readonly policyThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly referenceProjects: ReadonlyArray<EnvironmentProject>;
  readonly referenceEnvironments: ReadonlyArray<ComposerEnvironmentEntry>;
  readonly pathSearchEntries: ReadonlyArray<{
    readonly path: string;
    readonly kind: "file" | "directory";
  }>;
  readonly artifacts: Parameters<typeof searchComposerResources>[0]["artifacts"];
  readonly tabs: Parameters<typeof searchComposerResources>[0]["tabs"];
}): ComposerCommandItem[] {
  const { composerTrigger, selectedProviderStatus } = input;
  if (!composerTrigger) return [];

  if (composerTrigger.kind === "slash-command") {
    const q = composerTrigger.query.toLowerCase();
    const builtIn = BUILT_IN_SLASH_COMMANDS.filter((item) => item.command.includes(q));

    const providerCommands: ComposerCommandItem[] = [];
    for (const cmd of selectedProviderStatus?.slashCommands ?? []) {
      if (cmd.name.toLowerCase() === "sidechat" || !cmd.name.toLowerCase().includes(q)) continue;
      providerCommands.push({
        id: `pcmd:${cmd.name}`,
        type: "provider-slash-command" as const,
        command: cmd,
        label: `/${cmd.name}`,
        description: cmd.description ?? "",
      });
    }

    return [...builtIn, ...providerCommands];
  }

  if (composerTrigger.kind === "skill") {
    const enabledSkills = (selectedProviderStatus?.skills ?? []).filter((s) => s.enabled);
    const normalizedQuery = normalizeSearchQuery(composerTrigger.query, {
      trimLeadingPattern: /^\$+/,
    });

    if (!normalizedQuery) {
      return enabledSkills.slice(0, 20).map((skill) => ({
        id: `skill:${skill.name}`,
        type: "skill" as const,
        skill,
        label: skill.displayName ?? skill.name,
        description: skill.shortDescription ?? skill.description ?? "",
      }));
    }

    const ranked: Array<{
      item: (typeof enabledSkills)[number];
      score: number;
      tieBreaker: string;
    }> = [];
    for (const skill of enabledSkills) {
      const displayLabel = (skill.displayName ?? skill.name).toLowerCase();
      const scores = [
        scoreQueryMatch({
          value: skill.name.toLowerCase(),
          query: normalizedQuery,
          exactBase: 0,
          prefixBase: 2,
          boundaryBase: 4,
          includesBase: 6,
          fuzzyBase: 100,
          boundaryMarkers: ["-", "_", "/"],
        }),
        scoreQueryMatch({
          value: displayLabel,
          query: normalizedQuery,
          exactBase: 1,
          prefixBase: 3,
          boundaryBase: 5,
          includesBase: 7,
          fuzzyBase: 110,
        }),
        scoreQueryMatch({
          value: skill.shortDescription?.toLowerCase() ?? "",
          query: normalizedQuery,
          exactBase: 20,
          prefixBase: 22,
          boundaryBase: 24,
          includesBase: 26,
        }),
        scoreQueryMatch({
          value: skill.description?.toLowerCase() ?? "",
          query: normalizedQuery,
          exactBase: 30,
          prefixBase: 32,
          boundaryBase: 34,
          includesBase: 36,
        }),
      ].filter((s): s is number => s !== null);

      if (scores.length > 0) {
        insertRankedSearchResult(
          ranked,
          {
            item: skill,
            score: Math.min(...scores),
            tieBreaker: `${displayLabel}\u0000${skill.name}`,
          },
          20,
        );
      }
    }

    return ranked.map(({ item: skill }) => ({
      id: `skill:${skill.name}`,
      type: "skill" as const,
      skill,
      label: skill.displayName ?? skill.name,
      description: skill.shortDescription ?? skill.description ?? "",
    }));
  }

  if (composerTrigger.kind === "path") {
    const projectByKey = new Map(
      input.referenceProjects.map((project) => [`${project.environmentId}:${project.id}`, project]),
    );
    const referenceEnvironment = (candidateEnvironmentId: EnvironmentId) =>
      candidateEnvironmentId === input.environmentId ? null : candidateEnvironmentId;

    const chats = searchComposerReferenceChats({
      chats: input.policyThreads,
      query: composerTrigger.query,
      currentThread: { environmentId: input.environmentId, id: input.selectedThreadId },
      isHiddenProject: (projectEnvironmentId, projectId) => {
        const project = projectByKey.get(`${projectEnvironmentId}:${projectId}`);
        return project
          ? isOrchestratorProjectId(project.id) || isStorageCleanupProject(project)
          : false;
      },
    }).map(({ candidate: thread, rank }) => ({
      rank,
      item: {
        id: `chat:${thread.environmentId}:${thread.id}`,
        type: "chat" as const,
        reference: {
          kind: "chat" as const,
          id: thread.id,
          environmentId: referenceEnvironment(thread.environmentId),
        },
        label: thread.title,
        description: projectByKey.get(`${thread.environmentId}:${thread.projectId}`)?.title ?? "",
      },
    }));

    const projects = searchComposerReferenceProjects({
      projects: input.referenceProjects.filter((project) => !isBuiltInProject(project)),
      query: composerTrigger.query,
    }).map(({ candidate: project, rank }) => ({
      rank,
      item: {
        id: `project:${project.environmentId}:${project.id}`,
        type: "project" as const,
        reference: {
          kind: "project" as const,
          id: project.id,
          environmentId: referenceEnvironment(project.environmentId),
        },
        label: project.title,
        description: project.workspaceRoot,
      },
    }));

    const environments = searchComposerReferenceEnvironments({
      environments: input.referenceEnvironments.map((env) => {
        const os = formatEnvironmentPlatformOs(env.serverConfig?.environment.platform.os);
        const isCurrent = env.environmentId === input.environmentId;
        return {
          id: env.environmentId,
          label: env.label,
          aliases: [...(os ? [os] : []), ...(isCurrent ? ["this computer", "local"] : [])],
          isCurrent,
          isConnected: env.connection.phase === "connected",
          env,
        };
      }),
      query: composerTrigger.query,
    }).map(({ candidate: { env }, rank }) => ({
      rank,
      item: {
        id: `environment:${env.environmentId}`,
        type: "environment" as const,
        reference: {
          kind: "environment" as const,
          id: env.environmentId,
          environmentId: null,
        },
        label: env.label,
        description: formatEnvironmentReferenceDetail({
          isCurrent: env.environmentId === input.environmentId,
          platformOs: env.serverConfig?.environment.platform.os,
          phase: env.connection.phase,
        }),
      },
    }));

    const files: ComposerCommandItem[] = input.pathSearchEntries.map((entry) => {
      const parts = entry.path.split("/");
      return {
        id: `path:${entry.path}`,
        type: "path" as const,
        path: entry.path,
        kind: entry.kind,
        label: parts[parts.length - 1] ?? entry.path,
        description: parts.length > 1 ? parts.slice(0, -1).join("/") : "",
      };
    });

    const features = searchSollaFeatureMentions(composerTrigger.query);
    const tools = searchSollaToolMentions(input.sollaToolMentions, composerTrigger.query);
    const mentions = orderComposerMentionItems<ComposerCommandItem>({
      ...searchComposerResources({
        query: composerTrigger.query,
        artifacts: input.artifacts,
        tabs: input.tabs,
      }),
      query: composerTrigger.query,
      chats,
      projects,
      environments,
      files,
    });
    return composerTrigger.query
      ? [...features, ...tools, ...mentions]
      : [...mentions, ...features, ...tools];
  }

  return [];
}

export function useThreadComposerCommands(input: {
  readonly environmentId: EnvironmentId;
  readonly projectCwd: string | null;
  readonly draftMessage: string;
  readonly selectedThread: OrchestrationThreadShell;
  readonly serverConfig: T3ServerConfig | null;
  readonly selectedProviderStatus: ServerProviderStatus | null;
  readonly needsPolicyParentThreads: boolean;
  readonly onChangeDraftMessage: (value: string) => void;
  readonly onUpdateInteractionMode: (interactionMode: ProviderInteractionMode) => void;
  readonly onOpenNoSlopModal: () => void;
}) {
  const {
    draftMessage,
    environmentId,
    needsPolicyParentThreads,
    onChangeDraftMessage,
    onOpenNoSlopModal,
    onUpdateInteractionMode,
    projectCwd,
    selectedProviderStatus,
    selectedThread,
    serverConfig,
  } = input;

  const [composerSelection, setComposerSelection] = useState(() => ({
    start: draftMessage.length,
    end: draftMessage.length,
  }));
  const handleSelectionChange = useCallback((selection: ComposerEditorSelection) => {
    setComposerSelection(selection);
  }, []);
  useEffect(() => {
    const end = draftMessage.length;
    setComposerSelection((selection) => {
      const start = Math.min(selection.start, end);
      const selectionEnd = Math.min(selection.end, end);
      if (start === selection.start && selectionEnd === selection.end) {
        return selection;
      }
      return { start, end: selectionEnd };
    });
  }, [draftMessage.length]);

  const composerTrigger = useMemo<ComposerTrigger | null>(() => {
    if (composerSelection.start !== composerSelection.end) {
      return null;
    }
    return detectComposerTrigger(draftMessage, composerSelection.end);
  }, [composerSelection, draftMessage]);
  const isPathTriggerOpen = composerTrigger?.kind === "path";

  const policyThreads = useThreadShellsWhen(isPathTriggerOpen || needsPolicyParentThreads);
  const referenceProjects = useProjectsWhen(isPathTriggerOpen);
  const { environments: referenceEnvironments } = useEnvironments();

  // ── Trigger detection ────────────────────────────────────
  const pathSearch = useComposerPathSearch({
    environmentId,
    cwd: composerTrigger?.kind === "path" ? projectCwd : null,
    query: composerTrigger?.kind === "path" ? composerTrigger.query : null,
  });

  const mentionThread = composerTrigger?.kind === "path" ? selectedThread : null;
  const artifactList = useEnvironmentQuery(
    mentionThread
      ? threadArtifactEnvironment.list({
          environmentId,
          input: { threadId: mentionThread.id, includeArchived: true },
        })
      : null,
  ).data;
  const tabList = useEnvironmentQuery(
    mentionThread
      ? previewEnvironment.list({
          environmentId,
          input: { threadId: mentionThread.id },
        })
      : null,
  ).data;

  const composerMenuItems: ComposerCommandItem[] = useMemo(
    () =>
      buildComposerCommandItems({
        composerTrigger,
        environmentId,
        selectedThreadId: selectedThread.id,
        selectedProviderStatus,
        sollaToolMentions: serverConfig?.sollaToolMentions,
        policyThreads,
        referenceProjects,
        referenceEnvironments,
        pathSearchEntries: pathSearch.entries,
        artifacts: artifactList?.artifacts ?? [],
        tabs: tabList?.sessions ?? [],
      }),
    [
      artifactList,
      tabList,
      composerTrigger,
      pathSearch.entries,
      policyThreads,
      environmentId,
      selectedThread.id,
      serverConfig?.sollaToolMentions,
      referenceEnvironments,
      referenceProjects,
      selectedProviderStatus,
    ],
  );

  const handleCommandSelect = useCallback(
    (item: ComposerCommandItem) => {
      if (!composerTrigger) return;

      if (item.type === "slash-command" && item.command === "noslop") {
        const result = replaceTextRange(
          draftMessage,
          composerTrigger.rangeStart,
          composerTrigger.rangeEnd,
          "",
        );
        setComposerSelection({ start: result.cursor, end: result.cursor });
        onChangeDraftMessage(result.text);
        onOpenNoSlopModal();
        return;
      }

      if (
        item.type === "slash-command" &&
        (item.command === "plan" || item.command === "default")
      ) {
        const result = replaceTextRange(
          draftMessage,
          composerTrigger.rangeStart,
          composerTrigger.rangeEnd,
          "",
        );
        setComposerSelection({ start: result.cursor, end: result.cursor });
        onChangeDraftMessage(result.text);
        onUpdateInteractionMode(item.command);
        return;
      }

      let replacement = "";
      if (item.type === "path") {
        replacement = `${serializeComposerFileLink(item.path)} `;
      } else if (
        item.type === "chat" ||
        item.type === "project" ||
        item.type === "environment" ||
        item.type === "artifact" ||
        item.type === "tab"
      ) {
        replacement = `${serializeComposerReferenceLink(item.label, item.reference)} `;
      } else if (item.type === "solla-tool" || item.type === "solla-feature") {
        replacement = `${item.label} `;
      } else if (item.type === "skill") {
        replacement = `$${item.skill.name} `;
      } else if (item.type === "slash-command") {
        replacement = `/${item.command} `;
      } else if (item.type === "provider-slash-command") {
        replacement = `/${item.command.name} `;
      }

      const result = replaceTextRange(
        draftMessage,
        composerTrigger.rangeStart,
        composerTrigger.rangeEnd,
        replacement,
      );
      setComposerSelection({ start: result.cursor, end: result.cursor });
      onChangeDraftMessage(result.text);
    },
    [
      composerTrigger,
      draftMessage,
      onChangeDraftMessage,
      onOpenNoSlopModal,
      onUpdateInteractionMode,
    ],
  );

  return {
    composerSelection,
    handleSelectionChange,
    composerTrigger,
    composerMenuItems,
    isPathSearchPending: pathSearch.isPending,
    handleCommandSelect,
    policyThreads,
  };
}
