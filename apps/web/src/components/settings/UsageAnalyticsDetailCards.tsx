import {
  adeInjectionSummary,
  cacheEfficiencySummary,
  formatPercent,
  formatTokenCount,
  providerUsageBarSegments,
  selectProviderUsageAnalytics,
  type ProviderUsageBarSegment,
} from "@t3tools/client-runtime/state/project-statistics";
import type { OrchestrationUsageAnalyticsWindow, ProviderDriverKind } from "@t3tools/contracts";
import { useMemo, useState } from "react";

import { cn } from "../../lib/utils";
import {
  BAR_SLOT_CLASS,
  CACHE_SEGMENT_CLASS,
  SelectedProviderChip,
} from "./UsageAnalyticsPrimitives";

/** Cache efficiency & direct vs estimated token breakdown card. */
export function CacheUsageCard({
  analytics,
  id,
  providerBreakdowns,
  selectedProvider,
  onSelectProvider,
}: {
  analytics: OrchestrationUsageAnalyticsWindow;
  id?: string;
  providerBreakdowns?: ReadonlyArray<ProviderUsageBarSegment>;
  selectedProvider?: ProviderDriverKind | null;
  onSelectProvider?: (next: ProviderDriverKind | null) => void;
}) {
  const isControlled = onSelectProvider !== undefined;
  const [internalProvider, setInternalProvider] = useState<ProviderDriverKind | null>(null);
  const activeProvider = isControlled ? (selectedProvider ?? null) : internalProvider;
  const handleSelectProvider = isControlled ? onSelectProvider : setInternalProvider;

  const providers = useMemo(
    () => providerBreakdowns ?? providerUsageBarSegments(analytics),
    [analytics, providerBreakdowns],
  );
  const scopedAnalytics = useMemo(
    () => (isControlled ? analytics : selectProviderUsageAnalytics(analytics, activeProvider)),
    [activeProvider, analytics, isControlled],
  );

  const summary = useMemo(() => cacheEfficiencySummary(scopedAnalytics), [scopedAnalytics]);
  const hasAny = summary.totalTokens > 0;
  const showProviderList = providers.length > 1;

  return (
    <div
      id={id}
      className="flex min-w-0 flex-col justify-between gap-4 rounded-xl border border-[var(--line)] bg-card p-4 sm:p-5"
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h3 className="text-body font-medium text-foreground">Cache usage</h3>
            {activeProvider !== null ? (
              <SelectedProviderChip
                provider={activeProvider}
                onClear={() => handleSelectProvider(null)}
              />
            ) : null}
          </div>
          <span className="text-xs text-muted-foreground">{summary.sourceLabel}</span>
        </div>

        <div>
          <div className="flex items-baseline gap-2">
            <span className="text-2xl font-semibold tracking-[-0.03em] text-foreground tabular-nums">
              {hasAny ? formatPercent(summary.hitRate) : "—"}
            </span>
            <span className="text-xs text-muted-foreground">cache hit rate</span>
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
            {hasAny
              ? `${formatTokenCount(summary.cachedInputTokens)} of ${formatTokenCount(summary.totalInputTokens)} input tokens read from cache`
              : "No measured or estimated turns in this period"}
          </p>
        </div>

        <div className="flex h-2.5 w-full items-stretch gap-px overflow-hidden rounded-[4px] bg-[var(--surface-hover)] p-[1px] ring-1 ring-inset ring-[var(--line)]">
          {summary.segments
            .filter((segment) => segment.fraction > 0)
            .map((segment) => (
              <div
                key={segment.key}
                className={cn(
                  "h-full min-w-[3px] first:rounded-l-[3px] last:rounded-r-[3px]",
                  CACHE_SEGMENT_CLASS[segment.key],
                )}
                style={{ width: `${segment.fraction * 100}%` }}
                title={`${segment.label}: ${formatTokenCount(segment.value)} (${formatPercent(segment.fraction)})`}
              />
            ))}
        </div>

        <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5">
          {summary.segments.map((segment) => (
            <div key={segment.key} className="min-w-0">
              <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <span
                  className={cn("size-2 shrink-0 rounded-[2px]", CACHE_SEGMENT_CLASS[segment.key])}
                />
                <span className="truncate">{segment.label}</span>
              </dt>
              <dd className="mt-0.5 text-sm font-medium text-foreground tabular-nums">
                {formatTokenCount(segment.value)}
                {segment.fraction > 0 ? (
                  <span className="ms-1 text-xs font-normal text-muted-foreground">
                    {formatPercent(segment.fraction)}
                  </span>
                ) : null}
              </dd>
            </div>
          ))}
        </dl>

        {showProviderList ? (
          <div className="space-y-1.5 border-t border-[var(--line)] pt-3">
            <div className="flex items-center justify-between gap-2 text-caption font-medium text-muted-foreground">
              <span>By provider</span>
              {activeProvider !== null ? (
                <button
                  type="button"
                  onClick={() => handleSelectProvider(null)}
                  className="rounded-sm text-caption font-medium text-foreground/80 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  Show all
                </button>
              ) : null}
            </div>
            <ul className="space-y-1">
              {providers.map((entry) => {
                const selected = activeProvider === entry.provider;
                const dimmed = activeProvider !== null && !selected;
                return (
                  <li key={entry.provider}>
                    <button
                      type="button"
                      aria-pressed={selected}
                      onClick={() => handleSelectProvider(selected ? null : entry.provider)}
                      className={cn(
                        "flex min-h-7 w-full items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        selected && "bg-surface-hover ring-1 ring-inset ring-[var(--line)]",
                        dimmed && "opacity-60 hover:opacity-100",
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <span
                          className={cn(
                            "size-2 shrink-0 rounded-[2px]",
                            BAR_SLOT_CLASS[entry.colorSlot],
                          )}
                        />
                        <span
                          className={cn(
                            "truncate text-xs text-foreground",
                            selected && "font-medium",
                          )}
                        >
                          {entry.label}
                        </span>
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                        <span className="font-medium text-foreground">
                          {formatPercent(entry.hitRate)}
                        </span>{" "}
                        hit · {formatTokenCount(entry.cachedInputTokens)} /{" "}
                        {formatTokenCount(entry.totalInputTokens)}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}
      </div>

      {hasAny ? (
        <div className="space-y-1 border-t border-[var(--line)] pt-3 text-xs text-muted-foreground tabular-nums">
          {summary.source === "direct" ? (
            <p>
              Direct provider counts across {summary.reportedTurns.toLocaleString()}{" "}
              {summary.reportedTurns === 1 ? "turn" : "turns"}.
            </p>
          ) : summary.source === "estimated" ? (
            <p>
              Estimated from {summary.estimatedTurns.toLocaleString()}{" "}
              {summary.estimatedTurns === 1 ? "turn" : "turns"} without native usage reporting
              (assuming ~75% prefix reuse on multi-turn chats).
            </p>
          ) : (
            <p>
              Direct cache reads {formatTokenCount(summary.directCachedInputTokens)} (
              {summary.reportedTurns.toLocaleString()}{" "}
              {summary.reportedTurns === 1 ? "turn" : "turns"}) · Estimated cache reads{" "}
              {formatTokenCount(summary.estimatedCachedInputTokens)}
              {summary.estimatedTurns > 0
                ? ` (${summary.estimatedTurns.toLocaleString()} unmeasured ${summary.estimatedTurns === 1 ? "turn" : "turns"})`
                : " (providers without native cache metrics)"}
              .
            </p>
          )}
        </div>
      ) : null}
    </div>
  );
}

/** Input tokens spent on Solla's own ADE prompt and session injections. */
export function AdeInjectionCard({
  analytics,
  id,
  providerBreakdowns,
  selectedProvider,
  onSelectProvider,
}: {
  analytics: OrchestrationUsageAnalyticsWindow;
  id?: string;
  providerBreakdowns?: ReadonlyArray<ProviderUsageBarSegment>;
  selectedProvider?: ProviderDriverKind | null;
  onSelectProvider?: (next: ProviderDriverKind | null) => void;
}) {
  const isControlled = onSelectProvider !== undefined;
  const [internalProvider, setInternalProvider] = useState<ProviderDriverKind | null>(null);
  const activeProvider = isControlled ? (selectedProvider ?? null) : internalProvider;
  const handleSelectProvider = isControlled ? onSelectProvider : setInternalProvider;

  const providers = useMemo(
    () => providerBreakdowns ?? providerUsageBarSegments(analytics),
    [analytics, providerBreakdowns],
  );
  const scopedAnalytics = useMemo(
    () => (isControlled ? analytics : selectProviderUsageAnalytics(analytics, activeProvider)),
    [activeProvider, analytics, isControlled],
  );

  const summary = useMemo(() => adeInjectionSummary(scopedAnalytics), [scopedAnalytics]);
  const peak = Math.max(1, ...summary.rows.map((row) => row.tokens));
  const hasAny = summary.totalTokens > 0;
  const providersWithAde = useMemo(
    () => providers.filter((entry) => entry.adeTokens > 0),
    [providers],
  );
  const showProviderList = providersWithAde.length > 1;

  return (
    <div
      id={id}
      className="flex min-w-0 flex-col justify-between gap-4 rounded-xl border border-[var(--line)] bg-card p-4 sm:p-5"
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h3 className="text-body font-medium text-foreground">ADE prompt injections</h3>
            {activeProvider !== null ? (
              <SelectedProviderChip
                provider={activeProvider}
                onClear={() => handleSelectProvider(null)}
              />
            ) : null}
          </div>
          <span className="text-xs text-muted-foreground">{summary.sourceLabel}</span>
        </div>

        <div>
          <div className="flex items-baseline gap-2">
            <span className="text-2xl font-semibold tracking-[-0.03em] text-foreground tabular-nums">
              {hasAny ? `~${formatTokenCount(summary.totalTokens)}` : "—"}
            </span>
            <span className="text-xs text-muted-foreground">input tokens</span>
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
            {hasAny && summary.totalInputTokens > 0
              ? `${formatPercent(summary.shareOfInput)} of ${formatTokenCount(summary.totalInputTokens)} total input tokens`
              : "Context, policies and hints Solla adds to model turns"}
          </p>
        </div>

        <ul className="space-y-3">
          {summary.rows.map((row, index) => (
            <li key={row.key} className="space-y-1">
              <div className="flex items-baseline justify-between gap-3 text-xs">
                <span className="min-w-0 truncate font-medium text-foreground">{row.label}</span>
                <span className="shrink-0 text-foreground tabular-nums">
                  {row.tokens > 0 ? formatTokenCount(row.tokens) : "0"}
                  {row.tokens > 0 && summary.totalInputTokens > 0 ? (
                    <span className="ms-1.5 text-muted-foreground">
                      {formatPercent(row.shareOfInput)}
                    </span>
                  ) : null}
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--line)]">
                <div
                  className={cn(
                    "h-full rounded-full",
                    row.tokens === 0
                      ? "bg-transparent"
                      : index === 0
                        ? "bg-gold-500"
                        : "bg-gold-500/55",
                  )}
                  style={{
                    width: row.tokens === 0 ? "0%" : `${Math.max(3, (row.tokens / peak) * 100)}%`,
                  }}
                />
              </div>
              <p className="text-caption leading-snug text-muted-foreground sm:truncate">
                {row.detail}
              </p>
            </li>
          ))}
        </ul>

        {showProviderList ? (
          <div className="space-y-1.5 border-t border-[var(--line)] pt-3">
            <div className="flex items-center justify-between gap-2 text-caption font-medium text-muted-foreground">
              <span>By provider</span>
              {activeProvider !== null ? (
                <button
                  type="button"
                  onClick={() => handleSelectProvider(null)}
                  className="rounded-sm text-caption font-medium text-foreground/80 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  Show all
                </button>
              ) : null}
            </div>
            <ul className="space-y-1">
              {providersWithAde.map((entry) => {
                const selected = activeProvider === entry.provider;
                const dimmed = activeProvider !== null && !selected;
                return (
                  <li key={entry.provider}>
                    <button
                      type="button"
                      aria-pressed={selected}
                      onClick={() => handleSelectProvider(selected ? null : entry.provider)}
                      className={cn(
                        "flex min-h-7 w-full items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        selected && "bg-surface-hover ring-1 ring-inset ring-[var(--line)]",
                        dimmed && "opacity-60 hover:opacity-100",
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <span
                          className={cn(
                            "size-2 shrink-0 rounded-[2px]",
                            BAR_SLOT_CLASS[entry.colorSlot],
                          )}
                        />
                        <span
                          className={cn(
                            "truncate text-xs text-foreground",
                            selected && "font-medium",
                          )}
                        >
                          {entry.label}
                        </span>
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                        <span className="font-medium text-foreground">
                          ~{formatTokenCount(entry.adeTokens)}
                        </span>{" "}
                        · {formatPercent(entry.adeShareOfInput)} of input
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}
      </div>

      <p className="border-t border-[var(--line)] pt-3 text-xs text-muted-foreground">
        Subset of total input tokens (~4 chars/token). Session rules are typically served from
        prompt cache after turn 1.
      </p>
    </div>
  );
}
