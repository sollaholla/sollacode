import {
  agentUsageBarSegments,
  cacheEfficiencySummary,
  categoryUsageBarSegments,
  formatPercent,
  formatTokenCount,
  mergeUsageAnalytics,
  projectUsageBarSegments,
  providerUsageBarSegments,
  selectProviderUsageAnalytics,
  type ProjectOverview,
  type ProjectStatisticsEnvironmentState,
  type UsageAnalyticsWindowKey,
} from "@t3tools/client-runtime/state/project-statistics";
import type {
  EnvironmentId,
  OrchestrationUsageAnalytics,
  ProjectId,
  ProviderDriverKind,
} from "@t3tools/contracts";
import { providerDisplayLabel } from "@t3tools/shared/model";
import { useMemo, useState } from "react";

import { AdeInjectionCard, CacheUsageCard } from "./UsageAnalyticsDetailCards";
import {
  MacStyleUsageBar,
  ProviderFilterBar,
  WindowToggle,
  type StorageBarItem,
} from "./UsageAnalyticsPrimitives";

export { AdeInjectionCard, CacheUsageCard };

/**
 * Workspace-wide usage analytics block for Settings -> Projects:
 * macOS-storage-style bars (by project, by provider, and by app category),
 * provider filter buttons, and cache efficiency & ADE prompt injection cards.
 */
export function UsageAnalyticsSection({
  environments,
  overviews,
  onOpenProject,
}: {
  environments: ReadonlyArray<ProjectStatisticsEnvironmentState>;
  overviews: ReadonlyArray<ProjectOverview>;
  onOpenProject: (ref: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }) => void;
}) {
  const [windowKey, setWindowKey] = useState<UsageAnalyticsWindowKey>("last30Days");
  const [selectedProvider, setSelectedProvider] = useState<ProviderDriverKind | null>(null);

  const mergedAnalytics = useMemo(
    () => mergeUsageAnalytics(environments, overviews, windowKey),
    [environments, overviews, windowKey],
  );
  const providerSegments = useMemo(
    () => providerUsageBarSegments(mergedAnalytics),
    [mergedAnalytics],
  );
  const scopedAnalytics = useMemo(
    () => selectProviderUsageAnalytics(mergedAnalytics, selectedProvider),
    [mergedAnalytics, selectedProvider],
  );
  const projectSegments = useMemo(
    () => projectUsageBarSegments(overviews, windowKey, 5, selectedProvider),
    [overviews, windowKey, selectedProvider],
  );
  const agentSegments = useMemo(
    () => agentUsageBarSegments(environments, windowKey, 5, selectedProvider),
    [environments, windowKey, selectedProvider],
  );
  const categorySegments = useMemo(
    () => categoryUsageBarSegments(scopedAnalytics),
    [scopedAnalytics],
  );
  const mergedCacheSummary = useMemo(
    () => cacheEfficiencySummary(mergedAnalytics),
    [mergedAnalytics],
  );
  const scopedCacheSummary = useMemo(
    () => cacheEfficiencySummary(scopedAnalytics),
    [scopedAnalytics],
  );

  const projectBarItems = useMemo<ReadonlyArray<StorageBarItem>>(
    () =>
      projectSegments.map((segment) => ({
        key: segment.key,
        label: segment.label,
        tokens: segment.tokens,
        estimatedTokens: segment.estimatedTokens,
        fraction: segment.fraction,
        colorSlot: segment.colorSlot,
        costUsd: segment.costUsd,
        ...(segment.projectRef ? { onClick: () => onOpenProject(segment.projectRef!) } : {}),
      })),
    [onOpenProject, projectSegments],
  );

  const agentBarItems = useMemo<ReadonlyArray<StorageBarItem>>(
    () =>
      agentSegments.map((segment) => ({
        key: segment.key,
        label: segment.label,
        detail: `${segment.turns.toLocaleString()} ${segment.turns === 1 ? "turn" : "turns"}`,
        tokens: segment.tokens,
        estimatedTokens: segment.estimatedTokens,
        fraction: segment.fraction,
        colorSlot: segment.colorSlot,
        costUsd: segment.costUsd,
      })),
    [agentSegments],
  );
  const agentTotalTokens = useMemo(
    () => agentSegments.reduce((sum, segment) => sum + segment.tokens, 0),
    [agentSegments],
  );
  const agentEstimatedTokens = useMemo(
    () => agentSegments.reduce((sum, segment) => sum + segment.estimatedTokens, 0),
    [agentSegments],
  );

  const providerBarItems = useMemo<ReadonlyArray<StorageBarItem>>(
    () =>
      providerSegments.map((segment) => ({
        key: segment.key,
        label: segment.label,
        detail: `${formatPercent(segment.hitRate)} cache hit · ${segment.turns.toLocaleString()} ${segment.turns === 1 ? "turn" : "turns"}`,
        tokens: segment.tokens,
        estimatedTokens: segment.estimatedTokens,
        fraction: segment.fraction,
        colorSlot: segment.colorSlot,
        costUsd: segment.costUsd,
        selected: selectedProvider === segment.provider,
        onClick: () =>
          setSelectedProvider((current) =>
            current === segment.provider ? null : segment.provider,
          ),
      })),
    [providerSegments, selectedProvider],
  );

  const categoryBarItems = useMemo<ReadonlyArray<StorageBarItem>>(
    () =>
      categorySegments.map((segment) => ({
        key: segment.key,
        label: segment.label,
        detail: segment.description,
        tokens: segment.tokens,
        estimatedTokens: segment.estimatedTokens,
        fraction: segment.fraction,
        colorSlot: segment.colorSlot,
        costUsd: segment.costUsd,
      })),
    [categorySegments],
  );

  const selectedProviderLabel =
    selectedProvider === null ? null : providerDisplayLabel(undefined, selectedProvider);

  const scopedTotalLabel =
    scopedCacheSummary.totalTokens > 0
      ? `${formatTokenCount(scopedCacheSummary.totalTokens)} tokens${scopedCacheSummary.estimatedTurns > 0 ? " (incl. est.)" : ""}`
      : "No usage yet";
  const allProvidersTotalLabel =
    mergedCacheSummary.totalTokens > 0
      ? `${formatTokenCount(mergedCacheSummary.totalTokens)} tokens${mergedCacheSummary.estimatedTurns > 0 ? " (incl. est.)" : ""}`
      : "No usage yet";

  return (
    <div id="setting-usage-analytics" className="mb-6 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <div>
          <h2 className="text-sm font-semibold text-foreground">Usage analytics</h2>
          <p className="text-xs text-muted-foreground">
            Tokens spent by project, provider, app category, prompt cache and Solla ADE injections
          </p>
        </div>
        <WindowToggle value={windowKey} onChange={setWindowKey} />
      </div>

      <ProviderFilterBar
        providers={providerSegments}
        selectedProvider={selectedProvider}
        onSelectProvider={setSelectedProvider}
      />

      {/* Primary macOS-storage-style overview card */}
      <div className="space-y-5 rounded-xl border border-[var(--line)] bg-card p-4 sm:p-5">
        <div id="setting-usage-by-project">
          <MacStyleUsageBar
            title={selectedProviderLabel ? `By project · ${selectedProviderLabel}` : "By project"}
            totalLabel={scopedTotalLabel}
            defaultHint={
              projectBarItems.some((item) => item.onClick !== undefined)
                ? "Select a slice for details or open a project to inspect"
                : "Select a slice to inspect its share"
            }
            items={projectBarItems}
            emptyLabel={
              selectedProviderLabel
                ? `No ${selectedProviderLabel} project token usage recorded in this period`
                : "No project token usage recorded in this period"
            }
          />
        </div>

        {agentBarItems.length > 0 ? (
          <>
            <div className="border-t border-[var(--line)]" />
            <div id="setting-usage-by-agent">
              <MacStyleUsageBar
                title={
                  selectedProviderLabel
                    ? `By custom agent · ${selectedProviderLabel}`
                    : "By custom agent"
                }
                totalLabel={`${formatTokenCount(agentTotalTokens)} tokens${agentEstimatedTokens > 0 ? " (incl. est.)" : ""}`}
                defaultHint="Breakdown of Custom agents usage by each agent and its side chats"
                items={agentBarItems}
                emptyLabel="No custom agent token usage recorded in this period"
              />
            </div>
          </>
        ) : null}

        {providerBarItems.length > 0 ? (
          <>
            <div className="border-t border-[var(--line)]" />
            <div id="setting-usage-by-provider">
              <MacStyleUsageBar
                title="By provider"
                totalLabel={allProvidersTotalLabel}
                defaultHint={
                  selectedProviderLabel
                    ? `Filtered to ${selectedProviderLabel} — select again or choose All providers to reset`
                    : "Select a provider to filter projects, categories, cache and ADE injections"
                }
                items={providerBarItems}
                emptyLabel="No provider token usage recorded in this period"
              />
            </div>
          </>
        ) : null}

        <div className="border-t border-[var(--line)]" />

        <div id="setting-usage-by-category">
          <MacStyleUsageBar
            title={selectedProviderLabel ? `By category · ${selectedProviderLabel}` : "By category"}
            totalLabel={scopedTotalLabel}
            defaultHint="Project chats, side chats, custom agents, orchestrator and automated turns"
            items={categoryBarItems}
            emptyLabel={
              selectedProviderLabel
                ? `No ${selectedProviderLabel} category usage recorded in this period`
                : "No category usage recorded in this period"
            }
          />
        </div>
      </div>

      {/* Secondary detail cards: cache breakdown & ADE injections */}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <CacheUsageCard
          analytics={scopedAnalytics}
          id="setting-cache-usage"
          providerBreakdowns={providerSegments}
          selectedProvider={selectedProvider}
          onSelectProvider={setSelectedProvider}
        />
        <AdeInjectionCard
          analytics={scopedAnalytics}
          id="setting-ade-injections"
          providerBreakdowns={providerSegments}
          selectedProvider={selectedProvider}
          onSelectProvider={setSelectedProvider}
        />
      </div>
    </div>
  );
}

/** Per-project category bar + cache & ADE breakdown inside a project's detail page. */
export function ProjectAnalyticsBreakdown({
  analytics,
}: {
  analytics: OrchestrationUsageAnalytics;
}) {
  const [windowKey, setWindowKey] = useState<UsageAnalyticsWindowKey>("allTime");
  const [selectedProvider, setSelectedProvider] = useState<ProviderDriverKind | null>(null);
  const windowAnalytics = analytics[windowKey];
  const providerSegments = useMemo(
    () => providerUsageBarSegments(windowAnalytics),
    [windowAnalytics],
  );
  const scopedAnalytics = useMemo(
    () => selectProviderUsageAnalytics(windowAnalytics, selectedProvider),
    [windowAnalytics, selectedProvider],
  );
  const categorySegments = useMemo(
    () => categoryUsageBarSegments(scopedAnalytics),
    [scopedAnalytics],
  );
  const windowCacheSummary = useMemo(
    () => cacheEfficiencySummary(windowAnalytics),
    [windowAnalytics],
  );
  const scopedCacheSummary = useMemo(
    () => cacheEfficiencySummary(scopedAnalytics),
    [scopedAnalytics],
  );

  const categoryItems = useMemo<ReadonlyArray<StorageBarItem>>(
    () =>
      categorySegments.map((segment) => ({
        key: segment.key,
        label: segment.label,
        detail: segment.description,
        tokens: segment.tokens,
        estimatedTokens: segment.estimatedTokens,
        fraction: segment.fraction,
        colorSlot: segment.colorSlot,
        costUsd: segment.costUsd,
      })),
    [categorySegments],
  );

  if (windowCacheSummary.totalTokens === 0 && selectedProvider === null) return null;

  const selectedProviderLabel =
    selectedProvider === null ? null : providerDisplayLabel(undefined, selectedProvider);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <h3 className="text-body font-medium text-foreground">Breakdown</h3>
        <WindowToggle value={windowKey} onChange={setWindowKey} />
      </div>

      <ProviderFilterBar
        providers={providerSegments}
        selectedProvider={selectedProvider}
        onSelectProvider={setSelectedProvider}
      />

      {categoryItems.length > 0 ? (
        <div className="rounded-xl border border-[var(--line)] bg-card p-4 sm:p-5">
          <MacStyleUsageBar
            title={selectedProviderLabel ? `By category · ${selectedProviderLabel}` : "By category"}
            totalLabel={`${formatTokenCount(scopedCacheSummary.totalTokens)} tokens`}
            defaultHint="How this project's chats, side chats and automated turns split spend"
            items={categoryItems}
            emptyLabel="No usage in this period"
          />
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <CacheUsageCard
          analytics={scopedAnalytics}
          providerBreakdowns={providerSegments}
          selectedProvider={selectedProvider}
          onSelectProvider={setSelectedProvider}
        />
        <AdeInjectionCard
          analytics={scopedAnalytics}
          providerBreakdowns={providerSegments}
          selectedProvider={selectedProvider}
          onSelectProvider={setSelectedProvider}
        />
      </div>
    </div>
  );
}
