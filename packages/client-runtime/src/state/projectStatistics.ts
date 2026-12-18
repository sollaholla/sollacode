/**
 * Settings → Projects on web and mobile: what each project holds and has used,
 * joined onto the live project list so a rename or delete shows at once while
 * the numbers catch up on the next refresh.
 */

export {
  adeInjectionSummary,
  agentUsageBarSegments,
  cacheEfficiencySummary,
  categoryUsageBarSegments,
  projectUsageBarSegments,
  providerUsageBarSegments,
} from "./projectStatistics/analyticsBreakdown.ts";
export {
  mergeUsageAnalytics,
  selectProviderUsageAnalytics,
} from "./projectStatistics/analyticsMerge.ts";
export {
  dailyTokenSeries,
  formatByteSize,
  formatPercent,
  formatTokenCount,
  formatUsdAmount,
  providerUsageRows,
  storageSegments,
  tokenSegments,
  tokenTrackingNote,
  totalStorageBytes,
  totalTokens,
} from "./projectStatistics/formatting.ts";
export {
  agentStorageBytes,
  createProjectStatisticsAtomFamily,
  distinctFolderBytes,
  filterAgentOverviews,
  filterProjectOverviews,
  folderUsageNotes,
  isBuiltInProject,
  isStorageCleanupProject,
  joinAgentStatistics,
  joinProjectStatistics,
  projectStatisticsStatus,
  projectStorageBytes,
  projectWindowTokens,
  projectWindowTotalTokens,
  sollaOwnStorageBytes,
  sortProjectOverviews,
  storageCleanupThreads,
  summarizeProjectOverviews,
} from "./projectStatistics/overviews.ts";
export {
  PROJECT_SORT_OPTIONS,
  type AdeInjectionBucketKey,
  type AdeInjectionRow,
  type AdeInjectionSummary,
  type AgentOverview,
  type AgentUsageBarSegment,
  type CacheEfficiencySummary,
  type CategoryUsageBarSegment,
  type ProjectOverview,
  type ProjectSortKey,
  type ProjectStatisticsEnvironmentState,
  type ProjectStatisticsSummary,
  type ProjectUsageBarSegment,
  type ProviderUsageBarSegment,
  type ProviderUsageRow,
  type ShareSegment,
  type StorageSegmentKey,
  type TokenSegmentKey,
  type UsageAnalyticsWindowKey,
  type UsageColorSlot,
} from "./projectStatistics/types.ts";
