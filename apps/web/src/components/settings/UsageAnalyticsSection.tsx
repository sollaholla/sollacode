import {
  adeInjectionSummary,
  agentUsageBarSegments,
  cacheEfficiencySummary,
  categoryUsageBarSegments,
  formatPercent,
  formatTokenCount,
  formatUsdAmount,
  mergeUsageAnalytics,
  projectUsageBarSegments,
  providerUsageBarSegments,
  selectProviderUsageAnalytics,
  type ProjectOverview,
  type ProjectStatisticsEnvironmentState,
  type ProviderUsageBarSegment,
  type TokenSegmentKey,
  type UsageAnalyticsWindowKey,
  type UsageColorSlot,
} from "@t3tools/client-runtime/state/project-statistics";
import type {
  EnvironmentId,
  OrchestrationUsageAnalytics,
  OrchestrationUsageAnalyticsWindow,
  ProjectId,
  ProviderDriverKind,
} from "@t3tools/contracts";
import { providerDisplayLabel } from "@t3tools/shared/model";
import { useMemo, useState } from "react";

import { cn } from "../../lib/utils";

/**
 * Calibrated instrument palette for the macOS-storage-style bars:
 * Solla Gold leads the top slice; supporting hues stay restrained and legible
 * on both Obsidian Dark and Parchment Light surfaces.
 */
const BAR_SLOT_CLASS: Record<UsageColorSlot, string> = {
  0: "bg-gold-500",
  1: "bg-[#c87d4b] dark:bg-[#d68d5c]",
  2: "bg-[#4f7cac] dark:bg-[#6a98c8]",
  3: "bg-[#4b8f7b] dark:bg-[#5ca891]",
  4: "bg-[#7e6ba8] dark:bg-[#9985c4]",
  5: "bg-[var(--text-3)]",
};

const CACHE_SEGMENT_CLASS: Record<TokenSegmentKey, string> = {
  input: "bg-gold-500",
  cached: "bg-gold-300",
  cacheWrite: "bg-gold-700",
  output: "bg-[var(--text-2)]",
};

interface StorageBarItem {
  readonly key: string;
  readonly label: string;
  readonly tokens: number;
  readonly estimatedTokens: number;
  readonly fraction: number;
  readonly colorSlot: UsageColorSlot;
  readonly detail?: string;
  readonly costUsd?: number;
  readonly selected?: boolean;
  readonly onClick?: () => void;
}

function ProviderFilterBar({
  providers,
  selectedProvider,
  onSelectProvider,
}: {
  providers: ReadonlyArray<ProviderUsageBarSegment>;
  selectedProvider: ProviderDriverKind | null;
  onSelectProvider: (next: ProviderDriverKind | null) => void;
}) {
  if (providers.length === 0 && selectedProvider === null) return null;

  const hasSelectedInList =
    selectedProvider === null || providers.some((entry) => entry.provider === selectedProvider);

  return (
    <div
      role="group"
      aria-label="Filter usage by provider"
      className="flex flex-wrap items-center gap-1.5 px-1"
    >
      <button
        type="button"
        aria-pressed={selectedProvider === null}
        onClick={() => onSelectProvider(null)}
        className={cn(
          "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          selectedProvider === null
            ? "border-foreground/20 bg-foreground text-background"
            : "border-[var(--line)] bg-card text-muted-foreground hover:bg-surface-hover hover:text-foreground",
        )}
      >
        All providers
      </button>

      {providers.map((entry) => {
        const active = selectedProvider === entry.provider;
        return (
          <button
            key={entry.provider}
            type="button"
            aria-pressed={active}
            onClick={() => onSelectProvider(active ? null : entry.provider)}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              active
                ? "border-foreground/20 bg-foreground text-background"
                : "border-[var(--line)] bg-card text-muted-foreground hover:bg-surface-hover hover:text-foreground",
            )}
          >
            <span
              className={cn(
                "size-2 shrink-0 rounded-[2px]",
                active ? "bg-background/80" : BAR_SLOT_CLASS[entry.colorSlot],
              )}
            />
            <span>{entry.label}</span>
            <span
              className={cn(
                "tabular-nums",
                active ? "text-background/75" : "text-muted-foreground/80",
              )}
            >
              {formatPercent(entry.fraction)}
            </span>
          </button>
        );
      })}

      {!hasSelectedInList && selectedProvider !== null ? (
        <button
          type="button"
          aria-pressed
          onClick={() => onSelectProvider(null)}
          className="inline-flex items-center gap-1.5 rounded-full border border-foreground/20 bg-foreground px-2.5 py-1 text-xs font-medium text-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span>{providerDisplayLabel(undefined, selectedProvider)}</span>
          <span className="text-background/75">0%</span>
        </button>
      ) : null}
    </div>
  );
}

/**
 * macOS System Settings -> Storage style segmented usage bar with synchronized
 * hover/focus highlight between slices and the rounded-square swatch legend.
 */
function MacStyleUsageBar({
  title,
  totalLabel,
  defaultHint,
  items,
  emptyLabel,
}: {
  title: string;
  totalLabel: string;
  defaultHint: string;
  items: ReadonlyArray<StorageBarItem>;
  emptyLabel: string;
}) {
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const activeItem = activeKey === null ? null : (items.find((i) => i.key === activeKey) ?? null);
  const hasSelection = items.some((item) => item.selected === true);

  return (
    <div className="space-y-3" onPointerLeave={() => setActiveKey(null)}>
      <div className="flex items-baseline justify-between gap-4">
        <h3 className="text-[13px] font-medium text-foreground">{title}</h3>
        <span className="text-xs font-medium text-muted-foreground tabular-nums">{totalLabel}</span>
      </div>

      {/* Stationary detail readout: stays calm without floating tooltips jumping around */}
      <div className="flex min-h-5 items-center justify-between gap-3 text-xs">
        {activeItem ? (
          <>
            <span className="flex min-w-0 items-center gap-2 text-foreground">
              <span
                className={cn(
                  "size-2.5 shrink-0 rounded-[3px]",
                  BAR_SLOT_CLASS[activeItem.colorSlot],
                )}
              />
              <span className="truncate font-medium">{activeItem.label}</span>
              {activeItem.detail ? (
                <span className="hidden truncate text-muted-foreground sm:inline">
                  — {activeItem.detail}
                </span>
              ) : null}
            </span>
            <span className="shrink-0 text-foreground tabular-nums">
              {formatTokenCount(activeItem.tokens)}
              <span className="text-muted-foreground"> ({formatPercent(activeItem.fraction)})</span>
              {activeItem.costUsd && activeItem.costUsd > 0 ? (
                <span className="text-muted-foreground">
                  {" "}
                  · {formatUsdAmount(activeItem.costUsd)}
                </span>
              ) : null}
              {activeItem.estimatedTokens > 0 ? (
                <span className="text-muted-foreground">
                  {" "}
                  · {formatTokenCount(activeItem.estimatedTokens)} est.
                </span>
              ) : null}
            </span>
          </>
        ) : (
          <span className="text-muted-foreground">{defaultHint}</span>
        )}
      </div>

      {/* Segmented horizontal bar */}
      {items.length === 0 ? (
        <div className="flex h-5 items-center rounded-[6px] border border-[var(--line)] bg-[var(--surface-hover)] px-2.5 text-[11px] text-muted-foreground">
          {emptyLabel}
        </div>
      ) : (
        <div
          className="flex h-5 w-full items-stretch gap-px overflow-hidden rounded-[6px] bg-[var(--surface-hover)] p-[1px] ring-1 ring-inset ring-[var(--line)]"
          role="img"
          aria-label={`${title}: ${items.map((i) => `${i.label} ${formatPercent(i.fraction)}`).join(", ")}`}
        >
          {items.map((item) => {
            const dimmed =
              (activeKey !== null && activeKey !== item.key) ||
              (activeKey === null && hasSelection && !item.selected);
            const sharedClass = cn(
              "h-full min-w-[4px] transition-opacity duration-150 first:rounded-l-[4px] last:rounded-r-[4px]",
              BAR_SLOT_CLASS[item.colorSlot],
              dimmed ? "opacity-30" : "opacity-100",
              item.onClick &&
                "cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-card",
            );
            const style = { width: `${item.fraction * 100}%` };
            if (item.onClick) {
              return (
                <button
                  key={item.key}
                  type="button"
                  onClick={item.onClick}
                  onPointerEnter={() => setActiveKey(item.key)}
                  onFocus={() => setActiveKey(item.key)}
                  onBlur={() => setActiveKey((current) => (current === item.key ? null : current))}
                  aria-label={`${item.label}: ${formatTokenCount(item.tokens)} tokens (${formatPercent(item.fraction)})`}
                  aria-pressed={item.selected}
                  className={sharedClass}
                  style={style}
                />
              );
            }
            return (
              <div
                key={item.key}
                tabIndex={0}
                onPointerEnter={() => setActiveKey(item.key)}
                onFocus={() => setActiveKey(item.key)}
                onBlur={() => setActiveKey((current) => (current === item.key ? null : current))}
                aria-label={`${item.label}: ${formatTokenCount(item.tokens)} tokens (${formatPercent(item.fraction)})`}
                className={cn(
                  sharedClass,
                  "outline-none focus-visible:ring-2 focus-visible:ring-ring",
                )}
                style={style}
              />
            );
          })}
        </div>
      )}

      {/* Aligned rounded-square swatch legend */}
      {items.length > 0 ? (
        <ul className="grid grid-cols-1 gap-x-4 gap-y-1.5 sm:grid-cols-2 lg:grid-cols-3">
          {items.map((item) => {
            const dimmed =
              (activeKey !== null && activeKey !== item.key) ||
              (activeKey === null && hasSelection && !item.selected);
            const content = (
              <>
                <span className="flex min-w-0 items-center gap-2">
                  <span
                    className={cn(
                      "size-2.5 shrink-0 rounded-[3px]",
                      BAR_SLOT_CLASS[item.colorSlot],
                    )}
                  />
                  <span
                    className={cn(
                      "truncate text-xs text-foreground",
                      item.selected && "font-medium",
                    )}
                  >
                    {item.label}
                  </span>
                </span>
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  <span className="font-medium text-foreground">
                    {formatTokenCount(item.tokens)}
                  </span>{" "}
                  <span>{formatPercent(item.fraction)}</span>
                </span>
              </>
            );
            return (
              <li
                key={item.key}
                className={cn("min-w-0 transition-opacity duration-150", dimmed && "opacity-40")}
              >
                {item.onClick ? (
                  <button
                    type="button"
                    onClick={item.onClick}
                    onPointerEnter={() => setActiveKey(item.key)}
                    onFocus={() => setActiveKey(item.key)}
                    onBlur={() =>
                      setActiveKey((current) => (current === item.key ? null : current))
                    }
                    aria-pressed={item.selected}
                    className={cn(
                      "flex w-full items-baseline justify-between gap-2 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      item.selected && "bg-surface-hover ring-1 ring-inset ring-[var(--line)]",
                    )}
                  >
                    {content}
                  </button>
                ) : (
                  <div
                    onPointerEnter={() => setActiveKey(item.key)}
                    className="flex items-baseline justify-between gap-2 rounded-md px-1.5 py-1"
                  >
                    {content}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

function SelectedProviderChip({
  provider,
  onClear,
}: {
  provider: ProviderDriverKind;
  onClear?: () => void;
}) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-[var(--line)] bg-surface-row px-2 py-0.5 text-[11px] font-medium text-foreground">
      <span>{providerDisplayLabel(undefined, provider)}</span>
      {onClear ? (
        <button
          type="button"
          onClick={onClear}
          className="text-muted-foreground transition-colors hover:text-foreground"
          aria-label={`Show all providers instead of ${providerDisplayLabel(undefined, provider)}`}
        >
          · All
        </button>
      ) : null}
    </span>
  );
}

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
      className="flex flex-col justify-between gap-4 rounded-xl border border-[var(--line)] bg-card p-4 sm:p-5"
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h3 className="text-[13px] font-medium text-foreground">Cache usage</h3>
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
            <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-muted-foreground">
              <span>By provider</span>
              {activeProvider !== null ? (
                <button
                  type="button"
                  onClick={() => handleSelectProvider(null)}
                  className="text-[11px] font-medium text-foreground/80 transition-colors hover:text-foreground"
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
                        "flex w-full items-baseline justify-between gap-2 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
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
      className="flex flex-col justify-between gap-4 rounded-xl border border-[var(--line)] bg-card p-4 sm:p-5"
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h3 className="text-[13px] font-medium text-foreground">ADE prompt injections</h3>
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
              <p className="truncate text-[11px] text-muted-foreground">{row.detail}</p>
            </li>
          ))}
        </ul>

        {showProviderList ? (
          <div className="space-y-1.5 border-t border-[var(--line)] pt-3">
            <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-muted-foreground">
              <span>By provider</span>
              {activeProvider !== null ? (
                <button
                  type="button"
                  onClick={() => handleSelectProvider(null)}
                  className="text-[11px] font-medium text-foreground/80 transition-colors hover:text-foreground"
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
                        "flex w-full items-baseline justify-between gap-2 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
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

function WindowToggle({
  value,
  onChange,
}: {
  value: UsageAnalyticsWindowKey;
  onChange: (next: UsageAnalyticsWindowKey) => void;
}) {
  return (
    <div
      role="tablist"
      aria-label="Usage timeframe"
      className="inline-flex items-center rounded-lg border border-[var(--line)] bg-surface-row p-0.5 text-xs"
    >
      {(
        [
          ["last30Days", "30 days"],
          ["allTime", "All time"],
        ] as const
      ).map(([key, label]) => {
        const active = value === key;
        return (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(key)}
            className={cn(
              "rounded-[6px] px-2.5 py-1 font-medium transition-colors",
              active
                ? "bg-card text-foreground shadow-2xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}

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
          <h2 className="text-sm font-medium text-foreground">Usage analytics</h2>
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
      <div className="grid gap-3 lg:grid-cols-2">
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
        <h3 className="text-[13px] font-medium text-foreground">Breakdown</h3>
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

      <div className="grid gap-3 lg:grid-cols-2">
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
