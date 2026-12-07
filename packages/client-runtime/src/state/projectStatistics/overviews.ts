import type {
  EnvironmentId,
  OrchestrationGetProjectStatisticsResult,
  OrchestrationProjectFolders,
  OrchestrationProjectFolderUsage,
  OrchestrationProjectStatistics,
} from "@t3tools/contracts";
import { isOrchestratorProjectId, isQuickChatProjectId } from "@t3tools/shared/orchestratorIds";
import { isAgentsProjectId } from "@t3tools/shared/vmAgents";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/unstable/reactivity";

import { parseArchivedThreadsEnvironmentKey } from "../archivedThreads.ts";
import type { EnvironmentProject } from "../models.ts";
import { estimatedTokensOfWindow } from "./analyticsMerge.ts";
import { totalStorageBytes, totalTokens } from "./formatting.ts";
import type {
  AgentOverview,
  ProjectOverview,
  ProjectSortKey,
  ProjectStatisticsEnvironmentState,
  ProjectStatisticsSummary,
  UsageAnalyticsWindowKey,
} from "./types.ts";

/** One environment's statistics and folder sizes per key from `makeArchivedThreadsEnvironmentKey`. */
export function createProjectStatisticsAtomFamily<E, F>(options: {
  readonly getStatisticsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationGetProjectStatisticsResult, E>>;
  readonly getFoldersAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationProjectFolders, F>>;
  readonly labelPrefix: string;
}) {
  return Atom.family((environmentKey: string) =>
    Atom.make(
      (get): ReadonlyArray<ProjectStatisticsEnvironmentState> =>
        parseArchivedThreadsEnvironmentKey(environmentKey).map((environmentId) => {
          const result = get(options.getStatisticsAtom(environmentId));
          const folders = get(options.getFoldersAtom(environmentId));
          const folderValue = Option.getOrNull(AsyncResult.value(folders));
          return {
            environmentId,
            // A refresh keeps the last answer on screen rather than blanking it.
            result: Option.getOrNull(AsyncResult.value(result)),
            // An environment older than folder sizes fails this stream: no sizes, no error.
            folders: folderValue?.folders ?? null,
            agentFolders: folderValue?.agents ?? [],
            error: result._tag === "Failure" ? "Couldn't load project statistics." : null,
            isLoading: result.waiting,
          };
        }),
    ).pipe(Atom.withLabel(`${options.labelPrefix}:${environmentKey}`)),
  );
}

/** Loading and failure across environments, and the earliest turn any of them counted. */
export function projectStatisticsStatus(
  environments: ReadonlyArray<ProjectStatisticsEnvironmentState>,
): {
  readonly isLoading: boolean;
  readonly error: string | null;
  readonly tokenTrackingSince: string | null;
} {
  const since = environments
    .map((environment) => environment.result?.tokenTrackingSince ?? null)
    .filter((value): value is string => value !== null)
    .toSorted();
  return {
    isLoading: environments.some((environment) => environment.isLoading),
    error: environments.find((environment) => environment.error !== null)?.error ?? null,
    tokenTrackingSince: since[0] ?? null,
  };
}

type ProjectIdentity = { readonly id: string; readonly workspaceRoot: string };

/**
 * Storage cleanup's workspace, which the server creates under its base folder
 * with a generated id, so the folder is what identifies it.
 */
export function isStorageCleanupProject(project: ProjectIdentity): boolean {
  return /[\\/]maintenance[\\/]storage-cleanup[\\/]?$/u.test(project.workspaceRoot);
}

/** A workspace Solla Code keeps for itself: never a project to list, pick or remove. */
export function isBuiltInProject(project: ProjectIdentity): boolean {
  return (
    isOrchestratorProjectId(project.id) ||
    isAgentsProjectId(project.id) ||
    isQuickChatProjectId(project.id) ||
    isStorageCleanupProject(project)
  );
}

/** Chats in Storage cleanup's workspace, which no project list shows, newest first. */
export function storageCleanupThreads<
  T extends {
    readonly environmentId: string;
    readonly projectId: string;
    readonly archivedAt?: string | null;
    readonly updatedAt?: string | undefined;
  },
>(
  threads: ReadonlyArray<T>,
  projects: ReadonlyArray<EnvironmentProject>,
  environmentId: string,
): ReadonlyArray<T> {
  const cleanupIds = new Set(
    projects
      .filter((project) => project.environmentId === environmentId)
      .filter(isStorageCleanupProject)
      .map((project) => project.id as string),
  );
  return threads
    .filter(
      (thread) =>
        thread.environmentId === environmentId &&
        cleanupIds.has(thread.projectId) &&
        (thread.archivedAt ?? null) === null,
    )
    .toSorted((left, right) => (right.updatedAt ?? "").localeCompare(left.updatedAt ?? ""));
}

/** Every agent across environments, largest first. */
export function joinAgentStatistics(
  environments: ReadonlyArray<ProjectStatisticsEnvironmentState>,
): ReadonlyArray<AgentOverview> {
  return environments
    .flatMap((environment) =>
      (environment.result?.agents ?? []).map((statistics) => ({
        environmentId: environment.environmentId,
        statistics,
        folder:
          environment.agentFolders.find((entry) => entry.threadId === statistics.threadId)
            ?.folder ?? null,
      })),
    )
    .toSorted((left, right) => agentStorageBytes(right) - agentStorageBytes(left));
}

/** Everything an agent takes: its chats and its own folder, as far as each is known. */
export function agentStorageBytes(entry: Pick<AgentOverview, "statistics" | "folder">): number {
  return totalStorageBytes(entry.statistics.storage) + (entry.folder?.bytes ?? 0);
}

/** The agents whose names match every word of the filter. */
export function filterAgentOverviews(
  entries: ReadonlyArray<AgentOverview>,
  query: string,
): ReadonlyArray<AgentOverview> {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (name: string) => words.every((word) => name.toLowerCase().includes(word));
  return entries.filter((entry) => matches(entry.statistics.name));
}

/** What the orchestrator and Storage cleanup take; totals count it, the list does not. */
export function sollaOwnStorageBytes(entries: ReadonlyArray<ProjectOverview>): number {
  return entries
    .filter((entry) => entry.builtIn && !isAgentsProjectId(entry.project.id))
    .reduce((total, entry) => total + projectStorageBytes(entry), 0);
}

export function joinProjectStatistics(
  projects: ReadonlyArray<EnvironmentProject>,
  environments: ReadonlyArray<ProjectStatisticsEnvironmentState>,
): ReadonlyArray<ProjectOverview> {
  const statisticsByKey = new Map<string, OrchestrationProjectStatistics>();
  const foldersByKey = new Map<string, OrchestrationProjectFolderUsage>();
  for (const environment of environments) {
    for (const statistics of environment.result?.projects ?? []) {
      statisticsByKey.set(`${environment.environmentId}:${statistics.projectId}`, statistics);
    }
    for (const folder of environment.folders ?? []) {
      foldersByKey.set(`${environment.environmentId}:${folder.projectId}`, folder);
    }
  }
  return projects.map((project) => ({
    project,
    statistics: statisticsByKey.get(`${project.environmentId}:${project.id}`) ?? null,
    folder: foldersByKey.get(`${project.environmentId}:${project.id}`) ?? null,
    builtIn: isBuiltInProject(project),
  }));
}

/** Everything a project takes: its chats and its folder on disk, as far as each is known. */
export function projectStorageBytes(entry: Pick<ProjectOverview, "statistics" | "folder">): number {
  return (
    (entry.statistics ? totalStorageBytes(entry.statistics.storage) : 0) +
    (entry.folder?.bytes ?? 0)
  );
}

function isInsideRoot(child: string, parent: string): boolean {
  if (child === parent) return false;
  const separator = parent.includes("/") ? "/" : "\\";
  return child.startsWith(parent.endsWith(separator) ? parent : `${parent}${separator}`);
}

/**
 * Folder sizes added up once each: a project folder inside another measured
 * one, such as a repository under a home-folder project, is already in its total.
 */
export function distinctFolderBytes(entries: ReadonlyArray<ProjectOverview>): number {
  const measured = entries.filter((entry) => entry.folder?.bytes != null);
  const counted = new Set<string>();
  let total = 0;
  for (const entry of measured) {
    const { environmentId, workspaceRoot } = entry.project;
    const key = `${environmentId}:${workspaceRoot}`;
    if (counted.has(key)) continue;
    const nested = measured.some(
      (other) =>
        other.project.environmentId === environmentId &&
        isInsideRoot(workspaceRoot, other.project.workspaceRoot),
    );
    if (nested) continue;
    counted.add(key);
    total += entry.folder?.bytes ?? 0;
  }
  return total;
}

/** What to say beside a folder's size: why there is none, or what it leaves out. */
export function folderUsageNotes(
  folder: OrchestrationProjectFolderUsage | null,
): ReadonlyArray<string> {
  if (folder === null) return [];
  if (folder.error !== null) return [folder.error];
  const notes: string[] = [];
  if (folder.bytes === null)
    notes.push(folder.measuring ? "Measuring the folder…" : "Not measured yet.");
  if (folder.skippedFolders.length > 0) {
    notes.push(
      `Not counted: ${folder.skippedFolders.join(", ")}. macOS asks before an app reads these; give Solla Code Full Disk Access to include them.`,
    );
  }
  if (folder.unreadableFolders > 0) {
    notes.push(
      `${folder.unreadableFolders.toLocaleString()} ${folder.unreadableFolders === 1 ? "folder" : "folders"} inside couldn't be read.`,
    );
  }
  return notes;
}

const lastActivityOf = (entry: ProjectOverview) =>
  entry.statistics?.lastActivityAt ?? entry.project.updatedAt;

/** Built-in projects sink below the user's own; ties fall back to name. */
/**
 * Reported plus estimated tokens for one project and window, matching the
 * Usage Analytics bar breakdown so KPI tiles, project rows, and charts agree.
 */
export function projectWindowTokens(
  statistics: OrchestrationProjectStatistics,
  window: UsageAnalyticsWindowKey,
): {
  readonly reported: number;
  readonly estimated: number;
  readonly total: number;
} {
  const reported = totalTokens(statistics.tokens[window]);
  const estimated = estimatedTokensOfWindow(statistics.analytics?.[window]);
  return {
    reported,
    estimated,
    total: reported + estimated,
  };
}

export function projectWindowTotalTokens(
  statistics: OrchestrationProjectStatistics,
  window: UsageAnalyticsWindowKey,
): number {
  return projectWindowTokens(statistics, window).total;
}

export function sortProjectOverviews(
  entries: ReadonlyArray<ProjectOverview>,
  key: ProjectSortKey,
): ReadonlyArray<ProjectOverview> {
  const byName = (left: ProjectOverview, right: ProjectOverview) =>
    left.project.title.localeCompare(right.project.title, undefined, { sensitivity: "base" }) ||
    left.project.id.localeCompare(right.project.id);
  const measure = (entry: ProjectOverview): number => {
    if (key === "storage") {
      return entry.statistics === null && entry.folder?.bytes == null
        ? -1
        : projectStorageBytes(entry);
    }
    if (entry.statistics === null) return -1;
    return projectWindowTotalTokens(entry.statistics, "last30Days");
  };
  return entries.toSorted((left, right) => {
    if (left.builtIn !== right.builtIn) return left.builtIn ? 1 : -1;
    if (key === "name") return byName(left, right);
    if (key === "recent") {
      return lastActivityOf(right).localeCompare(lastActivityOf(left)) || byName(left, right);
    }
    return measure(right) - measure(left) || byName(left, right);
  });
}

/** Every word of the query must appear in the project's name or folder. */
export function filterProjectOverviews(
  entries: ReadonlyArray<ProjectOverview>,
  query: string,
): ReadonlyArray<ProjectOverview> {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return entries;
  return entries.filter((entry) => {
    const haystack = `${entry.project.title}\n${entry.project.workspaceRoot}`.toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

export function summarizeProjectOverviews(
  entries: ReadonlyArray<ProjectOverview>,
): ProjectStatisticsSummary {
  let storageBytes = 0;
  let tokensLast30Days = 0;
  let tokensLast30DaysEstimated = 0;
  let costLast30DaysUsd = 0;
  for (const { statistics } of entries) {
    if (statistics === null) continue;
    const windowTokens = projectWindowTokens(statistics, "last30Days");
    storageBytes += totalStorageBytes(statistics.storage);
    tokensLast30Days += windowTokens.total;
    tokensLast30DaysEstimated += windowTokens.estimated;
    costLast30DaysUsd += statistics.tokens.last30Days.costUsd;
  }
  storageBytes += distinctFolderBytes(entries);
  return {
    projects: entries.filter((entry) => !entry.builtIn).length,
    storageBytes,
    tokensLast30Days,
    tokensLast30DaysIncludesEstimate: tokensLast30DaysEstimated > 0,
    costLast30DaysUsd,
  };
}
