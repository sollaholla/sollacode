import type {
  EnvironmentId,
  OrchestrationAdeInjectionSource,
  OrchestrationAgentStatistics,
  OrchestrationGetProjectStatisticsResult,
  OrchestrationProjectFolders,
  OrchestrationProjectFolderUsage,
  OrchestrationProjectStatistics,
  OrchestrationUsageCategoryKey,
  OrchestrationUsageSource,
  ProjectId,
  ProviderDriverKind,
} from "@t3tools/contracts";

import type { EnvironmentProject } from "../models.ts";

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

export interface ProjectStatisticsSummary {
  readonly projects: number;
  readonly storageBytes: number;
  readonly tokensLast30Days: number;
  readonly tokensLast30DaysIncludesEstimate: boolean;
  readonly costLast30DaysUsd: number;
}

export interface ShareSegment<K extends string> {
  readonly key: K;
  readonly label: string;
  readonly value: number;
  /** Of the whole, 0 to 1; every segment is 0 when the whole is. */
  readonly fraction: number;
}

export type StorageSegmentKey = "folder" | "history" | "attachments" | "artifacts";

export type TokenSegmentKey = "input" | "cached" | "cacheWrite" | "output";

export interface ProviderUsageRow {
  readonly key: string;
  readonly label: string;
  readonly tokens: number;
  readonly costUsd: number;
  readonly turns: number;
  readonly fraction: number;
}

export type UsageAnalyticsWindowKey = "last30Days" | "allTime";

/** Calibrated palette slots shared by macOS-storage-style bars across web and mobile. */
export type UsageColorSlot = 0 | 1 | 2 | 3 | 4 | 5;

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
