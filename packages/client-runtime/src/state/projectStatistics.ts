import { isAgentsProjectId } from "@t3tools/shared/vmAgents";
import { isOrchestratorProjectId, isQuickChatProjectId } from "@t3tools/shared/orchestratorIds";
import {
  type EnvironmentId,
  type OrchestrationAdeInjectionSource,
  type OrchestrationAgentStatistics,
  type OrchestrationGetProjectStatisticsResult,
  type OrchestrationProjectDailyTokens,
  type OrchestrationProjectFolders,
  type OrchestrationProjectFolderUsage,
  type OrchestrationProjectProviderUsage,
  type OrchestrationProjectStatistics,
  type OrchestrationProjectStorage,
  type OrchestrationProviderUsageAnalytics,
  type OrchestrationTokenUsageTotals,
  type OrchestrationUsageAnalyticsWindow,
  type OrchestrationUsageCategoryKey,
  type OrchestrationUsageSource,
  type ProjectId,
  type ProviderDriverKind,
  type ServerProvider,
} from "@t3tools/contracts";
import { providerDisplayLabel } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/unstable/reactivity";

import { parseArchivedThreadsEnvironmentKey } from "./archivedThreads.ts";
import type { EnvironmentProject } from "./models.ts";

/**
 * Settings → Projects on web and mobile: what each project holds and has used,
 * joined onto the live project list so a rename or delete shows at once while
 * the numbers catch up on the next refresh.
 */

export interface ProjectStatisticsEnvironmentState {
  readonly environmentId: EnvironmentId;
  readonly result: OrchestrationGetProjectStatisticsResult | null;
  /** Each project folder's size on disk; null until the environment sends them. */
  readonly folders: ReadonlyArray<OrchestrationProjectFolderUsage> | null;
  /** Each agent's folder by its main chat; empty until the environment sends them. */
  readonly agentFolders: NonNullable<OrchestrationProjectFolders["agents"]>;
  readonly error: string | null;
  readonly isLoading: boolean;
}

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

export interface ProjectOverview {
  readonly project: EnvironmentProject;
  /** Null until the environment answers, or for a project added since it last did. */
  readonly statistics: OrchestrationProjectStatistics | null;
  /** The project folder's size on disk; null until the environment sends it. */
  readonly folder: OrchestrationProjectFolderUsage | null;
  /** Solla Code's own, not the person's: counted in totals, never listed as a project. */
  readonly builtIn: boolean;
}

/** One agent's share of the Agents project, for the list beside the projects. */
export interface AgentOverview {
  readonly environmentId: EnvironmentId;
  readonly statistics: OrchestrationAgentStatistics;
  /** The agent's own folder; null until the environment sends it. */
  readonly folder: OrchestrationProjectFolderUsage | null;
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

/** Every token the model processed: fresh and cached input, cache writes, and output. */
export function totalTokens(usage: OrchestrationTokenUsageTotals): number {
  return usage.inputTokens + usage.cachedInputTokens + usage.cacheWriteTokens + usage.outputTokens;
}

/** What a project's chats keep: history, attachments, and artifacts. */
export function totalStorageBytes(storage: OrchestrationProjectStorage): number {
  return storage.historyBytes + storage.attachmentBytes + storage.artifactBytes;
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

export type ProjectSortKey = "recent" | "name" | "storage" | "tokens";

export const PROJECT_SORT_OPTIONS: ReadonlyArray<{
  readonly key: ProjectSortKey;
  readonly label: string;
}> = [
  { key: "recent", label: "Recent activity" },
  { key: "name", label: "Name" },
  { key: "storage", label: "Storage" },
  { key: "tokens", label: "Tokens, 30 days" },
];

const lastActivityOf = (entry: ProjectOverview) =>
  entry.statistics?.lastActivityAt ?? entry.project.updatedAt;

/** Built-in projects sink below the user's own; ties fall back to name. */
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
    return totalTokens(entry.statistics.tokens.last30Days);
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

export interface ProjectStatisticsSummary {
  readonly projects: number;
  readonly storageBytes: number;
  readonly tokensLast30Days: number;
  readonly costLast30DaysUsd: number;
}

export function summarizeProjectOverviews(
  entries: ReadonlyArray<ProjectOverview>,
): ProjectStatisticsSummary {
  let storageBytes = 0;
  let tokensLast30Days = 0;
  let costLast30DaysUsd = 0;
  for (const { statistics } of entries) {
    if (statistics === null) continue;
    storageBytes += totalStorageBytes(statistics.storage);
    tokensLast30Days += totalTokens(statistics.tokens.last30Days);
    costLast30DaysUsd += statistics.tokens.last30Days.costUsd;
  }
  storageBytes += distinctFolderBytes(entries);
  return {
    projects: entries.filter((entry) => !entry.builtIn).length,
    storageBytes,
    tokensLast30Days,
    costLast30DaysUsd,
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The last `days` UTC days ending on the day the statistics were taken, with
 * the days nothing ran filled in as zero so a chart keeps its time axis.
 */
export function dailyTokenSeries(
  daily: ReadonlyArray<OrchestrationProjectDailyTokens>,
  generatedAt: string,
  days = 30,
): ReadonlyArray<OrchestrationProjectDailyTokens> {
  const tokensByDay = new Map(daily.map((entry) => [entry.day, entry.tokens]));
  const lastDayMs = Date.parse(`${generatedAt.slice(0, 10)}T00:00:00.000Z`);
  return Array.from({ length: days }, (_, index) => {
    const day = DateTime.formatIso(
      DateTime.makeUnsafe(lastDayMs - (days - 1 - index) * DAY_MS),
    ).slice(0, 10);
    return { day, tokens: tokensByDay.get(day) ?? 0 };
  });
}

export interface ShareSegment<K extends string> {
  readonly key: K;
  readonly label: string;
  readonly value: number;
  /** Of the whole, 0 to 1; every segment is 0 when the whole is. */
  readonly fraction: number;
}

function shares<K extends string>(
  parts: ReadonlyArray<{ readonly key: K; readonly label: string; readonly value: number }>,
): ReadonlyArray<ShareSegment<K>> {
  const whole = parts.reduce((sum, part) => sum + part.value, 0);
  return parts.map((part) => ({ ...part, fraction: whole > 0 ? part.value / whole : 0 }));
}

export type StorageSegmentKey = "folder" | "history" | "attachments" | "artifacts";

/** A project's storage in parts; the folder leads once it has been measured. */
export function storageSegments(
  storage: OrchestrationProjectStorage,
  folderBytes: number | null = null,
): ReadonlyArray<ShareSegment<StorageSegmentKey>> {
  return shares([
    ...(folderBytes === null
      ? []
      : [{ key: "folder" as const, label: "Folder on disk", value: folderBytes }]),
    { key: "history", label: "Chat history", value: storage.historyBytes },
    { key: "attachments", label: "Attachments", value: storage.attachmentBytes },
    { key: "artifacts", label: "Artifacts", value: storage.artifactBytes },
  ]);
}

export type TokenSegmentKey = "input" | "cached" | "cacheWrite" | "output";

export function tokenSegments(
  usage: OrchestrationTokenUsageTotals,
): ReadonlyArray<ShareSegment<TokenSegmentKey>> {
  return shares([
    { key: "input", label: "Input", value: usage.inputTokens },
    { key: "cached", label: "Cached input", value: usage.cachedInputTokens },
    { key: "cacheWrite", label: "Cache writes", value: usage.cacheWriteTokens },
    { key: "output", label: "Output", value: usage.outputTokens },
  ]);
}

export interface ProviderUsageRow {
  readonly key: string;
  readonly label: string;
  readonly tokens: number;
  readonly costUsd: number;
  readonly turns: number;
  readonly fraction: number;
}

/**
 * Providers as people named them. An instance since removed falls back to its
 * product name; models are deliberately not shown, since a provider can report
 * ids this client has never heard of.
 */
export function providerUsageRows(
  byProvider: ReadonlyArray<OrchestrationProjectProviderUsage>,
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ProviderUsageRow> {
  const displayNames = new Map(
    providers.map((provider) => [provider.instanceId, provider.displayName]),
  );
  const whole = byProvider.reduce((sum, entry) => sum + totalTokens(entry.usage), 0);
  return byProvider.map((entry) => {
    const tokens = totalTokens(entry.usage);
    return {
      key: entry.providerInstanceId,
      label: providerDisplayLabel(displayNames.get(entry.providerInstanceId), entry.provider),
      tokens,
      costUsd: entry.usage.costUsd,
      turns: entry.usage.turns,
      fraction: whole > 0 ? tokens / whole : 0,
    };
  });
}

const TRACKING_DATE = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

/** What the token numbers cover: turns since usage was first recorded, for providers that report it. */
export function tokenTrackingNote(since: string | null): string {
  return since === null
    ? "Token usage is counted from each turn that finishes from now on for providers that report usage. Turns from before this update weren't measured."
    : `Token usage counted since ${TRACKING_DATE.format(Date.parse(since))} for providers that report usage. Costs are what the provider reports at API rates, even when a subscription covers them.`;
}

/** Three significant digits at most, stepping up a unit once rounding reaches the next. */
function scaled(amount: number, base: number, units: ReadonlyArray<string>) {
  const round = (value: number) => Number(value.toFixed(value < 10 ? 2 : value < 100 ? 1 : 0));
  let value = Math.max(0, amount);
  let index = 0;
  while (index < units.length - 1 && round(value) >= base) {
    value /= base;
    index += 1;
  }
  return { value: index === 0 ? Math.round(value) : round(value), unit: units[index]! };
}

/** "0 B", "980 B", "12.4 KB", "312 MB", "1.82 GB". */
export function formatByteSize(bytes: number): string {
  const { value, unit } = scaled(bytes, 1024, ["B", "KB", "MB", "GB", "TB"]);
  return `${value} ${unit}`;
}

/** "0", "950", "12.3K", "4.56M", "1.2B". */
export function formatTokenCount(tokens: number): string {
  const { value, unit } = scaled(tokens, 1000, ["", "K", "M", "B", "T"]);
  return `${value}${unit}`;
}

/** Fractions of a cent read as "<$0.01" rather than a misleading "$0.00". */
export function formatUsdAmount(usd: number): string {
  if (usd <= 0) return "$0.00";
  if (usd < 0.01) return "<$0.01";
  return `$${usd.toLocaleString("en-US", {
    minimumFractionDigits: usd < 1000 ? 2 : 0,
    maximumFractionDigits: usd < 1000 ? 2 : 0,
  })}`;
}

/** Compact whole percentage; tiny non-zero shares read as "<1%" instead of "0%". */
export function formatPercent(fraction: number): string {
  if (!Number.isFinite(fraction) || fraction <= 0) return "0%";
  if (fraction < 0.005) return "<1%";
  return `${Math.round(Math.min(1, fraction) * 100)}%`;
}

// ── Advanced usage analytics ───────────────────────────────────────────────

export type UsageAnalyticsWindowKey = "last30Days" | "allTime";

/** Calibrated palette slots shared by macOS-storage-style bars across web and mobile. */
export type UsageColorSlot = 0 | 1 | 2 | 3 | 4 | 5;

const USAGE_CATEGORY_META: Record<
  OrchestrationUsageCategoryKey,
  {
    readonly label: string;
    readonly description: string;
    readonly colorSlot: UsageColorSlot;
  }
> = {
  projectChats: {
    label: "Project chats",
    description: "Direct turns in your project chats",
    colorSlot: 0,
  },
  sideChats: {
    label: "Side chats",
    description: "Branched and delegated side conversations",
    colorSlot: 1,
  },
  agents: {
    label: "Custom agents",
    description: "Always-on agents and their chats",
    colorSlot: 2,
  },
  orchestrator: {
    label: "Orchestrator",
    description: "Voice and text orchestrator sessions",
    colorSlot: 3,
  },
  automated: {
    label: "Automated turns",
    description: "Auto-continues, project checks, schedules and cleanup",
    colorSlot: 4,
  },
};

const EMPTY_TOTALS: OrchestrationTokenUsageTotals = {
  turns: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  costUsd: 0,
};

function addTokenTotals(
  left: OrchestrationTokenUsageTotals,
  right: OrchestrationTokenUsageTotals,
): OrchestrationTokenUsageTotals {
  return {
    turns: left.turns + right.turns,
    inputTokens: left.inputTokens + right.inputTokens,
    cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
    cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    reasoningTokens: left.reasoningTokens + right.reasoningTokens,
    costUsd: Math.round((left.costUsd + right.costUsd) * 100) / 100,
  };
}

function estimatedTokensOfWindow(
  window: Pick<OrchestrationUsageAnalyticsWindow, "byCategory"> | undefined,
): number {
  if (window === undefined) return 0;
  // Sum category-level unmeasured estimates rather than raw cache estimated fields,
  // because estimated cache carved out of already-reported input tokens is already
  // included in `reportedTokens`.
  let sum = 0;
  for (const category of window.byCategory) {
    sum += category.estimatedTokens;
  }
  return sum;
}

function mergeUsageSource(
  current: OrchestrationUsageSource,
  next: OrchestrationUsageSource,
): OrchestrationUsageSource {
  if (current === "none") return next;
  if (next === "none" || current === next) return current;
  return "mixed";
}

function mergeAdeSource(
  current: OrchestrationAdeInjectionSource,
  next: OrchestrationAdeInjectionSource,
): OrchestrationAdeInjectionSource {
  if (current === "none") return next;
  if (next === "none" || current === next) return current;
  return "mixed";
}

interface MutableMergedAnalyticsSlice {
  totals: OrchestrationTokenUsageTotals;
  directInputTokens: number;
  directCachedInputTokens: number;
  directCacheWriteTokens: number;
  directOutputTokens: number;
  estimatedInputTokens: number;
  estimatedCachedInputTokens: number;
  estimatedCacheWriteTokens: number;
  estimatedOutputTokens: number;
  reportedTurns: number;
  estimatedTurns: number;
  cacheSource: OrchestrationUsageSource;
  sessionPolicies: number;
  agentAndSideChatContext: number;
  hostToolsHints: number;
  automatedPrompts: number;
  adeSource: OrchestrationAdeInjectionSource;
  readonly categories: Map<
    OrchestrationUsageCategoryKey,
    { usage: OrchestrationTokenUsageTotals; estimatedTokens: number }
  >;
}

function createMutableMergedSlice(): MutableMergedAnalyticsSlice {
  return {
    totals: EMPTY_TOTALS,
    directInputTokens: 0,
    directCachedInputTokens: 0,
    directCacheWriteTokens: 0,
    directOutputTokens: 0,
    estimatedInputTokens: 0,
    estimatedCachedInputTokens: 0,
    estimatedCacheWriteTokens: 0,
    estimatedOutputTokens: 0,
    reportedTurns: 0,
    estimatedTurns: 0,
    cacheSource: "none",
    sessionPolicies: 0,
    agentAndSideChatContext: 0,
    hostToolsHints: 0,
    automatedPrompts: 0,
    adeSource: "none",
    categories: new Map(),
  };
}

function addCategoryToSlice(
  slice: MutableMergedAnalyticsSlice,
  category: OrchestrationUsageCategoryKey,
  usage: OrchestrationTokenUsageTotals,
  estimatedTokens: number,
): void {
  const existing = slice.categories.get(category) ?? { usage: EMPTY_TOTALS, estimatedTokens: 0 };
  slice.categories.set(category, {
    usage: addTokenTotals(existing.usage, usage),
    estimatedTokens: existing.estimatedTokens + estimatedTokens,
  });
}

function foldAnalyticsSlice(
  target: MutableMergedAnalyticsSlice,
  source: Omit<OrchestrationUsageAnalyticsWindow, "byProvider">,
): void {
  target.totals = addTokenTotals(target.totals, source.totals);
  target.directInputTokens += source.cache.directInputTokens;
  target.directCachedInputTokens += source.cache.directCachedInputTokens;
  target.directCacheWriteTokens += source.cache.directCacheWriteTokens;
  target.directOutputTokens += source.cache.directOutputTokens;
  target.estimatedInputTokens += source.cache.estimatedInputTokens;
  target.estimatedCachedInputTokens += source.cache.estimatedCachedInputTokens;
  target.estimatedCacheWriteTokens += source.cache.estimatedCacheWriteTokens;
  target.estimatedOutputTokens += source.cache.estimatedOutputTokens;
  target.reportedTurns += source.cache.reportedTurns;
  target.estimatedTurns += source.cache.estimatedTurns;
  target.cacheSource = mergeUsageSource(target.cacheSource, source.cache.source);

  target.sessionPolicies += source.adeInjection.sessionPolicies;
  target.agentAndSideChatContext += source.adeInjection.agentAndSideChatContext;
  target.hostToolsHints += source.adeInjection.hostToolsHints;
  target.automatedPrompts += source.adeInjection.automatedPrompts;
  target.adeSource = mergeAdeSource(target.adeSource, source.adeInjection.source);

  for (const entry of source.byCategory) {
    addCategoryToSlice(target, entry.category, entry.usage, entry.estimatedTokens);
  }
}

function finishMergedSlice(
  slice: MutableMergedAnalyticsSlice,
): Omit<OrchestrationUsageAnalyticsWindow, "byProvider"> {
  const byCategory = [...slice.categories.entries()]
    .map(([category, bucket]) => ({
      category,
      usage: bucket.usage,
      estimatedTokens: bucket.estimatedTokens,
    }))
    .filter((entry) => totalTokens(entry.usage) + entry.estimatedTokens > 0)
    .toSorted(
      (left, right) =>
        totalTokens(right.usage) +
        right.estimatedTokens -
        (totalTokens(left.usage) + left.estimatedTokens),
    );

  return {
    totals: slice.totals,
    cache: {
      directInputTokens: slice.directInputTokens,
      directCachedInputTokens: slice.directCachedInputTokens,
      directCacheWriteTokens: slice.directCacheWriteTokens,
      directOutputTokens: slice.directOutputTokens,
      estimatedInputTokens: slice.estimatedInputTokens,
      estimatedCachedInputTokens: slice.estimatedCachedInputTokens,
      estimatedCacheWriteTokens: slice.estimatedCacheWriteTokens,
      estimatedOutputTokens: slice.estimatedOutputTokens,
      reportedTurns: slice.reportedTurns,
      estimatedTurns: slice.estimatedTurns,
      source: slice.cacheSource,
    },
    adeInjection: {
      sessionPolicies: slice.sessionPolicies,
      agentAndSideChatContext: slice.agentAndSideChatContext,
      hostToolsHints: slice.hostToolsHints,
      automatedPrompts: slice.automatedPrompts,
      totalTokens:
        slice.sessionPolicies +
        slice.agentAndSideChatContext +
        slice.hostToolsHints +
        slice.automatedPrompts,
      source: slice.adeSource,
    },
    byCategory,
  };
}

function combinedCacheTokens(cache: OrchestrationUsageAnalyticsWindow["cache"]): number {
  return (
    cache.directInputTokens +
    cache.directCachedInputTokens +
    cache.directCacheWriteTokens +
    cache.directOutputTokens +
    cache.estimatedInputTokens +
    cache.estimatedCachedInputTokens +
    cache.estimatedCacheWriteTokens +
    cache.estimatedOutputTokens
  );
}

/**
 * Merges usage analytics across all connected environments for the chosen time window.
 * Falls back gracefully to basic project token totals for older servers that don't
 * yet send `analytics`.
 */
export function mergeUsageAnalytics(
  environments: ReadonlyArray<ProjectStatisticsEnvironmentState>,
  overviews: ReadonlyArray<ProjectOverview>,
  window: UsageAnalyticsWindowKey,
): OrchestrationUsageAnalyticsWindow {
  const overall = createMutableMergedSlice();
  const providers = new Map<ProviderDriverKind, MutableMergedAnalyticsSlice>();

  const getOrCreateProvider = (provider: ProviderDriverKind) => {
    const existing = providers.get(provider);
    if (existing) return existing;
    const created = createMutableMergedSlice();
    providers.set(provider, created);
    return created;
  };

  const environmentsWithAnalytics = new Set<EnvironmentId>();
  for (const environment of environments) {
    const analytics = environment.result?.analytics?.[window];
    if (analytics === undefined) continue;
    environmentsWithAnalytics.add(environment.environmentId);
    foldAnalyticsSlice(overall, analytics);
    for (const providerEntry of analytics.byProvider ?? []) {
      foldAnalyticsSlice(getOrCreateProvider(providerEntry.provider), providerEntry);
    }
  }

  // Fallback for connected environments running an older server without `analytics`.
  for (const entry of overviews) {
    if (entry.statistics === null) continue;
    if (environmentsWithAnalytics.has(entry.project.environmentId)) continue;
    const usage = entry.statistics.tokens[window];
    if (totalTokens(usage) === 0) continue;
    const category: OrchestrationUsageCategoryKey = isOrchestratorProjectId(entry.project.id)
      ? "orchestrator"
      : isAgentsProjectId(entry.project.id)
        ? "agents"
        : isStorageCleanupProject(entry.project)
          ? "automated"
          : "projectChats";

    overall.totals = addTokenTotals(overall.totals, usage);
    overall.directInputTokens += usage.inputTokens;
    overall.directCachedInputTokens += usage.cachedInputTokens;
    overall.directCacheWriteTokens += usage.cacheWriteTokens;
    overall.directOutputTokens += usage.outputTokens;
    overall.reportedTurns += usage.turns;
    overall.cacheSource = mergeUsageSource(overall.cacheSource, "direct");
    addCategoryToSlice(overall, category, usage, 0);

    if (window === "allTime") {
      for (const providerRow of entry.statistics.tokens.byProvider) {
        if (totalTokens(providerRow.usage) === 0) continue;
        const target = getOrCreateProvider(providerRow.provider);
        target.totals = addTokenTotals(target.totals, providerRow.usage);
        target.directInputTokens += providerRow.usage.inputTokens;
        target.directCachedInputTokens += providerRow.usage.cachedInputTokens;
        target.directCacheWriteTokens += providerRow.usage.cacheWriteTokens;
        target.directOutputTokens += providerRow.usage.outputTokens;
        target.reportedTurns += providerRow.usage.turns;
        target.cacheSource = mergeUsageSource(target.cacheSource, "direct");
        addCategoryToSlice(target, category, providerRow.usage, 0);
      }
    }
  }

  const byProvider: Array<OrchestrationProviderUsageAnalytics> = [...providers.entries()]
    .map(([provider, slice]) => ({
      provider,
      ...finishMergedSlice(slice),
    }))
    .filter((entry) => combinedCacheTokens(entry.cache) > 0)
    .toSorted(
      (left, right) =>
        combinedCacheTokens(right.cache) - combinedCacheTokens(left.cache) ||
        String(left.provider).localeCompare(String(right.provider)),
    );

  return {
    ...finishMergedSlice(overall),
    ...(byProvider.length > 0 ? { byProvider } : {}),
  };
}

/**
 * Returns either the full analytics window (when `provider` is null) or the slice
 * scoped to a single provider driver so Cache, ADE, and Category components can
 * render per-provider breakdowns without duplicating calculations.
 */
export function selectProviderUsageAnalytics(
  analytics: OrchestrationUsageAnalyticsWindow,
  provider: ProviderDriverKind | null,
): OrchestrationUsageAnalyticsWindow {
  if (provider === null) return analytics;
  const match = analytics.byProvider?.find((entry) => entry.provider === provider);
  if (match) {
    return {
      totals: match.totals,
      cache: match.cache,
      adeInjection: match.adeInjection,
      byCategory: match.byCategory,
      ...(analytics.byProvider ? { byProvider: analytics.byProvider } : {}),
    };
  }
  return {
    ...finishMergedSlice(createMutableMergedSlice()),
    ...(analytics.byProvider ? { byProvider: analytics.byProvider } : {}),
  };
}

export interface ProviderUsageBarSegment {
  readonly key: ProviderDriverKind;
  readonly provider: ProviderDriverKind;
  readonly label: string;
  readonly tokens: number;
  readonly reportedTokens: number;
  readonly estimatedTokens: number;
  readonly costUsd: number;
  readonly turns: number;
  readonly hitRate: number;
  readonly cachedInputTokens: number;
  readonly totalInputTokens: number;
  readonly adeTokens: number;
  readonly adeShareOfInput: number;
  readonly fraction: number;
  readonly colorSlot: UsageColorSlot;
}

/** Segments and per-provider summaries for the "By provider" bar and provider filter buttons. */
export function providerUsageBarSegments(
  analytics: OrchestrationUsageAnalyticsWindow,
): ReadonlyArray<ProviderUsageBarSegment> {
  const entries = analytics.byProvider ?? [];
  const computed = entries
    .map((entry) => {
      const cache = cacheEfficiencySummary(entry);
      const ade = adeInjectionSummary(entry);
      return {
        provider: entry.provider,
        label: providerDisplayLabel(undefined, entry.provider),
        tokens: cache.totalTokens,
        reportedTokens: totalTokens(entry.totals),
        estimatedTokens: estimatedTokensOfWindow(entry),
        costUsd: entry.totals.costUsd,
        turns: cache.reportedTurns + cache.estimatedTurns,
        hitRate: cache.hitRate,
        cachedInputTokens: cache.cachedInputTokens,
        totalInputTokens: cache.totalInputTokens,
        adeTokens: ade.totalTokens,
        adeShareOfInput: ade.shareOfInput,
      };
    })
    .filter((entry) => entry.tokens > 0)
    .toSorted((left, right) => right.tokens - left.tokens || left.label.localeCompare(right.label));

  const whole = computed.reduce((sum, entry) => sum + entry.tokens, 0);
  return computed.map((entry, index) => ({
    key: entry.provider,
    ...entry,
    fraction: whole > 0 ? entry.tokens / whole : 0,
    colorSlot: Math.min(5, index) as UsageColorSlot,
  }));
}

export interface ProjectUsageBarSegment {
  readonly key: string;
  readonly label: string;
  readonly tokens: number;
  readonly reportedTokens: number;
  readonly estimatedTokens: number;
  readonly costUsd: number;
  readonly fraction: number;
  readonly colorSlot: UsageColorSlot;
  readonly kind: "project" | "agents" | "orchestrator" | "other";
  readonly projectRef: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  } | null;
}

/**
 * Segments for the macOS-storage-style "By project" bar: top projects by token
 * consumption (plus built-in Agents and Orchestrator when non-empty), folding
 * any long tail into a single neutral "Other" slice.
 */
export function projectUsageBarSegments(
  overviews: ReadonlyArray<ProjectOverview>,
  window: UsageAnalyticsWindowKey,
  maxNamedSlices = 5,
  selectedProvider: ProviderDriverKind | null = null,
): ReadonlyArray<ProjectUsageBarSegment> {
  interface RawSlice {
    readonly key: string;
    readonly label: string;
    readonly reportedTokens: number;
    readonly estimatedTokens: number;
    readonly costUsd: number;
    readonly kind: "project" | "agents" | "orchestrator" | "other";
    readonly projectRef: {
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
    } | null;
  }

  const slices: Array<RawSlice> = [];
  let agentsReported = 0;
  let agentsEstimated = 0;
  let agentsCost = 0;
  let orchestratorReported = 0;
  let orchestratorEstimated = 0;
  let orchestratorCost = 0;
  let maintenanceReported = 0;
  let maintenanceEstimated = 0;
  let maintenanceCost = 0;

  for (const entry of overviews) {
    if (entry.statistics === null) continue;
    let reported = 0;
    let estimated = 0;
    let costUsd = 0;
    if (selectedProvider === null) {
      const usage = entry.statistics.tokens[window];
      reported = totalTokens(usage);
      estimated = estimatedTokensOfWindow(entry.statistics.analytics?.[window]);
      costUsd = usage.costUsd;
    } else {
      const providerSlice = entry.statistics.analytics?.[window]?.byProvider?.find(
        (candidate) => candidate.provider === selectedProvider,
      );
      if (providerSlice) {
        reported = totalTokens(providerSlice.totals);
        estimated = estimatedTokensOfWindow(providerSlice);
        costUsd = providerSlice.totals.costUsd;
      } else if (entry.statistics.analytics === undefined && window === "allTime") {
        for (const providerRow of entry.statistics.tokens.byProvider) {
          if (providerRow.provider !== selectedProvider) continue;
          reported += totalTokens(providerRow.usage);
          costUsd += providerRow.usage.costUsd;
        }
      }
    }
    if (reported + estimated <= 0) continue;

    if (isAgentsProjectId(entry.project.id)) {
      agentsReported += reported;
      agentsEstimated += estimated;
      agentsCost += costUsd;
      continue;
    }
    if (isOrchestratorProjectId(entry.project.id)) {
      orchestratorReported += reported;
      orchestratorEstimated += estimated;
      orchestratorCost += costUsd;
      continue;
    }
    if (isStorageCleanupProject(entry.project)) {
      maintenanceReported += reported;
      maintenanceEstimated += estimated;
      maintenanceCost += costUsd;
      continue;
    }

    slices.push({
      key: `${entry.project.environmentId}:${entry.project.id}`,
      label: entry.project.title,
      reportedTokens: reported,
      estimatedTokens: estimated,
      costUsd,
      kind: "project",
      projectRef: {
        environmentId: entry.project.environmentId,
        projectId: entry.project.id,
      },
    });
  }

  if (agentsReported + agentsEstimated > 0) {
    slices.push({
      key: "built-in:agents",
      label: "Custom agents",
      reportedTokens: agentsReported,
      estimatedTokens: agentsEstimated,
      costUsd: agentsCost,
      kind: "agents",
      projectRef: null,
    });
  }
  if (orchestratorReported + orchestratorEstimated > 0) {
    slices.push({
      key: "built-in:orchestrator",
      label: "Orchestrator",
      reportedTokens: orchestratorReported,
      estimatedTokens: orchestratorEstimated,
      costUsd: orchestratorCost,
      kind: "orchestrator",
      projectRef: null,
    });
  }

  const sorted = slices.toSorted(
    (left, right) =>
      right.reportedTokens + right.estimatedTokens - (left.reportedTokens + left.estimatedTokens) ||
      left.label.localeCompare(right.label),
  );

  const primary = sorted.slice(0, maxNamedSlices);
  const overflow = sorted.slice(maxNamedSlices);

  const otherReported =
    maintenanceReported + overflow.reduce((sum, slice) => sum + slice.reportedTokens, 0);
  const otherEstimated =
    maintenanceEstimated + overflow.reduce((sum, slice) => sum + slice.estimatedTokens, 0);
  const otherCost = maintenanceCost + overflow.reduce((sum, slice) => sum + slice.costUsd, 0);

  const combined: Array<RawSlice> = [
    ...primary,
    ...(otherReported + otherEstimated > 0
      ? [
          {
            key: "other",
            label:
              overflow.length > 0
                ? `Other (${overflow.length + (maintenanceReported + maintenanceEstimated > 0 ? 1 : 0)})`
                : "Maintenance",
            reportedTokens: otherReported,
            estimatedTokens: otherEstimated,
            costUsd: otherCost,
            kind: "other" as const,
            projectRef: null,
          },
        ]
      : []),
  ];

  const whole = combined.reduce(
    (sum, slice) => sum + slice.reportedTokens + slice.estimatedTokens,
    0,
  );
  return combined.map((slice, index) => {
    const tokens = slice.reportedTokens + slice.estimatedTokens;
    const colorSlot: UsageColorSlot =
      slice.kind === "other" ? 5 : (Math.min(4, index) as UsageColorSlot);
    return {
      key: slice.key,
      label: slice.label,
      tokens,
      reportedTokens: slice.reportedTokens,
      estimatedTokens: slice.estimatedTokens,
      costUsd: Math.round(slice.costUsd * 100) / 100,
      fraction: whole > 0 ? tokens / whole : 0,
      colorSlot,
      kind: slice.kind,
      projectRef: slice.projectRef,
    };
  });
}

export interface AgentUsageBarSegment {
  readonly key: string;
  readonly label: string;
  readonly tokens: number;
  readonly reportedTokens: number;
  readonly estimatedTokens: number;
  readonly costUsd: number;
  readonly turns: number;
  readonly fraction: number;
  readonly colorSlot: UsageColorSlot;
  readonly kind: "agent" | "other";
}

/**
 * Segments for the macOS-storage-style "By custom agent" bar: breaks down
 * Custom agents spend by each live agent (and its side chats), folding any
 * long tail into a single neutral "Other" slice.
 */
export function agentUsageBarSegments(
  environments: ReadonlyArray<ProjectStatisticsEnvironmentState>,
  window: UsageAnalyticsWindowKey,
  maxNamedSlices = 5,
  selectedProvider: ProviderDriverKind | null = null,
): ReadonlyArray<AgentUsageBarSegment> {
  interface RawAgentSlice {
    readonly key: string;
    readonly label: string;
    readonly reportedTokens: number;
    readonly estimatedTokens: number;
    readonly costUsd: number;
    readonly turns: number;
    readonly kind: "agent" | "other";
  }

  const slices: Array<RawAgentSlice> = [];
  for (const environment of environments) {
    const agents = environment.result?.agents ?? [];
    for (const agent of agents) {
      let reported = 0;
      let estimated = 0;
      let costUsd = 0;
      let turns = 0;
      const windowAnalytics = agent.analytics?.[window];
      if (selectedProvider === null) {
        if (windowAnalytics !== undefined) {
          reported = totalTokens(windowAnalytics.totals);
          estimated = estimatedTokensOfWindow(windowAnalytics);
          costUsd = windowAnalytics.totals.costUsd;
          turns = windowAnalytics.cache.reportedTurns + windowAnalytics.cache.estimatedTurns;
        } else {
          const fallbackTotals =
            window === "allTime"
              ? (agent.tokensAllTime ?? agent.tokensLast30Days)
              : agent.tokensLast30Days;
          reported = totalTokens(fallbackTotals);
          costUsd = fallbackTotals.costUsd;
          turns = fallbackTotals.turns;
        }
      } else if (windowAnalytics !== undefined) {
        const providerSlice = windowAnalytics.byProvider?.find(
          (candidate) => candidate.provider === selectedProvider,
        );
        if (providerSlice) {
          reported = totalTokens(providerSlice.totals);
          estimated = estimatedTokensOfWindow(providerSlice);
          costUsd = providerSlice.totals.costUsd;
          turns = providerSlice.cache.reportedTurns + providerSlice.cache.estimatedTurns;
        }
      }
      if (reported + estimated <= 0) continue;
      slices.push({
        key: `${environment.environmentId}:${agent.threadId}`,
        label: agent.name,
        reportedTokens: reported,
        estimatedTokens: estimated,
        costUsd,
        turns,
        kind: "agent",
      });
    }
  }

  const sorted = slices.toSorted(
    (left, right) =>
      right.reportedTokens + right.estimatedTokens - (left.reportedTokens + left.estimatedTokens) ||
      left.label.localeCompare(right.label),
  );
  const primary = sorted.slice(0, maxNamedSlices);
  const overflow = sorted.slice(maxNamedSlices);

  const otherReported = overflow.reduce((sum, slice) => sum + slice.reportedTokens, 0);
  const otherEstimated = overflow.reduce((sum, slice) => sum + slice.estimatedTokens, 0);
  const otherCost = overflow.reduce((sum, slice) => sum + slice.costUsd, 0);
  const otherTurns = overflow.reduce((sum, slice) => sum + slice.turns, 0);

  const combined: Array<RawAgentSlice> = [
    ...primary,
    ...(otherReported + otherEstimated > 0
      ? [
          {
            key: "other-agents",
            label: `Other (${overflow.length})`,
            reportedTokens: otherReported,
            estimatedTokens: otherEstimated,
            costUsd: otherCost,
            turns: otherTurns,
            kind: "other" as const,
          },
        ]
      : []),
  ];

  const whole = combined.reduce(
    (sum, slice) => sum + slice.reportedTokens + slice.estimatedTokens,
    0,
  );
  return combined.map((slice, index) => {
    const tokens = slice.reportedTokens + slice.estimatedTokens;
    const colorSlot: UsageColorSlot =
      slice.kind === "other" ? 5 : (Math.min(4, index) as UsageColorSlot);
    return {
      key: slice.key,
      label: slice.label,
      tokens,
      reportedTokens: slice.reportedTokens,
      estimatedTokens: slice.estimatedTokens,
      costUsd: Math.round(slice.costUsd * 100) / 100,
      turns: slice.turns,
      fraction: whole > 0 ? tokens / whole : 0,
      colorSlot,
      kind: slice.kind,
    };
  });
}

export interface CategoryUsageBarSegment {
  readonly key: OrchestrationUsageCategoryKey;
  readonly label: string;
  readonly description: string;
  readonly tokens: number;
  readonly reportedTokens: number;
  readonly estimatedTokens: number;
  readonly costUsd: number;
  readonly turns: number;
  readonly fraction: number;
  readonly colorSlot: UsageColorSlot;
}

/** Segments for the macOS-storage-style "By category" bar across Solla's app aspects. */
export function categoryUsageBarSegments(
  analytics: OrchestrationUsageAnalyticsWindow,
): ReadonlyArray<CategoryUsageBarSegment> {
  const whole = analytics.byCategory.reduce(
    (sum, entry) => sum + totalTokens(entry.usage) + entry.estimatedTokens,
    0,
  );
  return analytics.byCategory
    .map((entry) => {
      const reportedTokens = totalTokens(entry.usage);
      const tokens = reportedTokens + entry.estimatedTokens;
      const meta = USAGE_CATEGORY_META[entry.category];
      return {
        key: entry.category,
        label: meta.label,
        description: meta.description,
        tokens,
        reportedTokens,
        estimatedTokens: entry.estimatedTokens,
        costUsd: entry.usage.costUsd,
        turns: entry.usage.turns,
        fraction: whole > 0 ? tokens / whole : 0,
        colorSlot: meta.colorSlot,
      };
    })
    .filter((segment) => segment.tokens > 0);
}

export interface CacheEfficiencySummary {
  readonly totalTokens: number;
  readonly totalInputTokens: number;
  readonly freshInputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly directCachedInputTokens: number;
  readonly directCacheWriteTokens: number;
  readonly estimatedCachedInputTokens: number;
  readonly estimatedCacheWriteTokens: number;
  readonly reportedTurns: number;
  readonly estimatedTurns: number;
  readonly hitRate: number;
  readonly source: OrchestrationUsageSource;
  readonly sourceLabel: string;
  readonly segments: ReadonlyArray<ShareSegment<TokenSegmentKey>>;
}

const CACHE_SOURCE_LABELS: Record<OrchestrationUsageSource, string> = {
  direct: "Reported",
  mixed: "Reported + est.",
  estimated: "Estimated",
  none: "No data",
};

export function cacheEfficiencySummary(
  analytics: Pick<OrchestrationUsageAnalyticsWindow, "cache">,
): CacheEfficiencySummary {
  const { cache } = analytics;
  const freshInputTokens = cache.directInputTokens + cache.estimatedInputTokens;
  const cachedInputTokens = cache.directCachedInputTokens + cache.estimatedCachedInputTokens;
  const cacheWriteTokens = cache.directCacheWriteTokens + cache.estimatedCacheWriteTokens;
  const outputTokens = cache.directOutputTokens + cache.estimatedOutputTokens;
  const totalInputTokens = freshInputTokens + cachedInputTokens + cacheWriteTokens;
  const total = totalInputTokens + outputTokens;
  const hitRate = totalInputTokens > 0 ? cachedInputTokens / totalInputTokens : 0;

  return {
    totalTokens: total,
    totalInputTokens,
    freshInputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    outputTokens,
    directCachedInputTokens: cache.directCachedInputTokens,
    directCacheWriteTokens: cache.directCacheWriteTokens,
    estimatedCachedInputTokens: cache.estimatedCachedInputTokens,
    estimatedCacheWriteTokens: cache.estimatedCacheWriteTokens,
    reportedTurns: cache.reportedTurns,
    estimatedTurns: cache.estimatedTurns,
    hitRate,
    source: cache.source,
    sourceLabel: CACHE_SOURCE_LABELS[cache.source],
    segments: shares<TokenSegmentKey>([
      { key: "input", label: "Fresh input", value: freshInputTokens },
      { key: "cached", label: "Cached reads", value: cachedInputTokens },
      { key: "cacheWrite", label: "Cache writes", value: cacheWriteTokens },
      { key: "output", label: "Output", value: outputTokens },
    ]),
  };
}

export type AdeInjectionBucketKey =
  | "sessionPolicies"
  | "agentAndSideChatContext"
  | "hostToolsHints"
  | "automatedPrompts";

export interface AdeInjectionRow {
  readonly key: AdeInjectionBucketKey;
  readonly label: string;
  readonly detail: string;
  readonly tokens: number;
  readonly shareOfAde: number;
  readonly shareOfInput: number;
}

export interface AdeInjectionSummary {
  readonly totalTokens: number;
  readonly totalInputTokens: number;
  readonly shareOfInput: number;
  readonly source: OrchestrationAdeInjectionSource;
  readonly sourceLabel: string;
  readonly rows: ReadonlyArray<AdeInjectionRow>;
}

const ADE_SOURCE_LABELS: Record<OrchestrationAdeInjectionSource, string> = {
  measured: "Measured",
  mixed: "Measured + est.",
  estimated: "Estimated",
  none: "No data",
};

const ADE_BUCKET_META: ReadonlyArray<{
  readonly key: AdeInjectionBucketKey;
  readonly label: string;
  readonly detail: string;
}> = [
  {
    key: "sessionPolicies",
    label: "System rules & policies",
    detail: "MCP server context, Agent mode rules, local server & browser policies",
  },
  {
    key: "agentAndSideChatContext",
    label: "Agent & side-chat context",
    detail: "Custom agent identity and side-chat guardrails",
  },
  {
    key: "hostToolsHints",
    label: "Host tools hints",
    detail: "Per-turn shell bridge instructions for non-native MCP providers",
  },
  {
    key: "automatedPrompts",
    label: "Automated prompts",
    detail: "Auto-continues, project checks, resumes and scheduled task prompts",
  },
];

export function adeInjectionSummary(
  analytics: Pick<OrchestrationUsageAnalyticsWindow, "adeInjection" | "cache">,
): AdeInjectionSummary {
  const { adeInjection, cache } = analytics;
  const totalInputTokens =
    cache.directInputTokens +
    cache.directCachedInputTokens +
    cache.directCacheWriteTokens +
    cache.estimatedInputTokens +
    cache.estimatedCachedInputTokens +
    cache.estimatedCacheWriteTokens;
  const totalTokens = adeInjection.totalTokens;
  const shareOfInput = totalInputTokens > 0 ? Math.min(1, totalTokens / totalInputTokens) : 0;

  const rows: Array<AdeInjectionRow> = ADE_BUCKET_META.map((meta) => {
    const tokens = adeInjection[meta.key];
    return {
      key: meta.key,
      label: meta.label,
      detail: meta.detail,
      tokens,
      shareOfAde: totalTokens > 0 ? tokens / totalTokens : 0,
      shareOfInput: totalInputTokens > 0 ? Math.min(1, tokens / totalInputTokens) : 0,
    };
  }).toSorted((left, right) => right.tokens - left.tokens);

  return {
    totalTokens,
    totalInputTokens,
    shareOfInput,
    source: adeInjection.source,
    sourceLabel: ADE_SOURCE_LABELS[adeInjection.source],
    rows,
  };
}
