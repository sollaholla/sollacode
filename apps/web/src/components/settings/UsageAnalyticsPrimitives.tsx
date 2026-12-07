import {
  formatPercent,
  formatTokenCount,
  formatUsdAmount,
  type ProviderUsageBarSegment,
  type TokenSegmentKey,
  type UsageAnalyticsWindowKey,
  type UsageColorSlot,
} from "@t3tools/client-runtime/state/project-statistics";
import type { ProviderDriverKind } from "@t3tools/contracts";
import { providerDisplayLabel } from "@t3tools/shared/model";
import { useState } from "react";

import { cn } from "../../lib/utils";

/**
 * Calibrated instrument palette for the macOS-storage-style bars:
 * Solla Gold leads the top slice; supporting hues stay restrained and legible
 * on both Obsidian Dark and Parchment Light surfaces.
 */
export const BAR_SLOT_CLASS: Record<UsageColorSlot, string> = {
  0: "bg-gold-500",
  1: "bg-[#c87d4b] dark:bg-[#d68d5c]",
  2: "bg-[#4f7cac] dark:bg-[#6a98c8]",
  3: "bg-[#4b8f7b] dark:bg-[#5ca891]",
  4: "bg-[#7e6ba8] dark:bg-[#9985c4]",
  5: "bg-[var(--text-3)]",
};

export const CACHE_SEGMENT_CLASS: Record<TokenSegmentKey, string> = {
  input: "bg-gold-500",
  cached: "bg-gold-300",
  cacheWrite: "bg-gold-700",
  output: "bg-[var(--text-2)]",
};

export interface StorageBarItem {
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

export function ProviderFilterBar({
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
          "inline-flex min-h-11 items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0 sm:px-2.5 pointer-coarse:min-h-11",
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
              "inline-flex min-h-11 items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0 sm:px-2.5 pointer-coarse:min-h-11",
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
                active ? "text-background/75" : "text-muted-foreground",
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
          className="inline-flex min-h-11 items-center gap-1.5 rounded-full border border-foreground/20 bg-foreground px-3 py-1 text-xs font-medium text-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0 sm:px-2.5 pointer-coarse:min-h-11"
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
export function MacStyleUsageBar({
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

export function SelectedProviderChip({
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
          className="inline-flex min-h-11 items-center rounded-sm px-1 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0 sm:px-0 pointer-coarse:min-h-11"
          aria-label={`Show all providers instead of ${providerDisplayLabel(undefined, provider)}`}
        >
          · All
        </button>
      ) : null}
    </span>
  );
}

export function WindowToggle({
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
              "inline-flex min-h-11 items-center rounded-[6px] px-3 py-1 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0 sm:px-2.5 pointer-coarse:min-h-11",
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
