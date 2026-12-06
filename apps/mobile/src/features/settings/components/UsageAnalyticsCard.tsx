import {
  adeInjectionSummary,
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
  type ProviderUsageBarSegment,
  type UsageAnalyticsWindowKey,
  type UsageColorSlot,
} from "@t3tools/client-runtime/state/project-statistics";
import type {
  EnvironmentId,
  OrchestrationUsageAnalyticsWindow,
  ProjectId,
  ProviderDriverKind,
} from "@t3tools/contracts";
import { providerDisplayLabel } from "@t3tools/shared/model";
import { useMemo, useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../../components/AppText";
import { cn } from "../../../lib/cn";
import { SettingsSection } from "./SettingsSection";

const BAR_SLOT_CLASS: Record<UsageColorSlot, string> = {
  0: "bg-[#d9a93a]",
  1: "bg-[#c87d4b]",
  2: "bg-[#4f7cac]",
  3: "bg-[#4b8f7b]",
  4: "bg-[#7e6ba8]",
  5: "bg-foreground-tertiary",
};

interface MobileBarItem {
  readonly key: string;
  readonly label: string;
  readonly tokens: number;
  readonly fraction: number;
  readonly colorSlot: UsageColorSlot;
  readonly selected?: boolean;
  readonly onPress?: () => void;
}

function MobileProviderFilterPills(props: {
  readonly providers: ReadonlyArray<ProviderUsageBarSegment>;
  readonly selectedProvider: ProviderDriverKind | null;
  readonly onSelectProvider: (next: ProviderDriverKind | null) => void;
}) {
  if (props.providers.length === 0 && props.selectedProvider === null) return null;
  const hasSelectedInList =
    props.selectedProvider === null ||
    props.providers.some((entry) => entry.provider === props.selectedProvider);

  return (
    <View className="flex-row flex-wrap items-center gap-1.5">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected: props.selectedProvider === null }}
        hitSlop={{ top: 10, bottom: 10, left: 4, right: 4 }}
        onPress={() => props.onSelectProvider(null)}
        className={cn(
          "rounded-full border px-2.5 py-1 active:opacity-70",
          props.selectedProvider === null
            ? "border-foreground bg-foreground"
            : "border-border bg-sheet",
        )}
      >
        <Text
          className={cn(
            "text-xs",
            props.selectedProvider === null
              ? "font-t3-medium text-card"
              : "text-foreground-secondary",
          )}
        >
          All providers
        </Text>
      </Pressable>

      {props.providers.map((entry) => {
        const active = props.selectedProvider === entry.provider;
        return (
          <Pressable
            key={entry.provider}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            hitSlop={{ top: 10, bottom: 10, left: 4, right: 4 }}
            onPress={() => props.onSelectProvider(active ? null : entry.provider)}
            className={cn(
              "flex-row items-center gap-1.5 rounded-full border px-2.5 py-1 active:opacity-70",
              active ? "border-foreground bg-foreground" : "border-border bg-sheet",
            )}
          >
            <View
              className={cn(
                "size-2 rounded-[2px]",
                active ? "bg-card/80" : BAR_SLOT_CLASS[entry.colorSlot],
              )}
            />
            <Text
              className={cn(
                "text-xs",
                active ? "font-t3-medium text-card" : "text-foreground-secondary",
              )}
            >
              {entry.label} · {formatPercent(entry.fraction)}
            </Text>
          </Pressable>
        );
      })}

      {!hasSelectedInList && props.selectedProvider !== null ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ selected: true }}
          hitSlop={{ top: 10, bottom: 10, left: 4, right: 4 }}
          onPress={() => props.onSelectProvider(null)}
          className="rounded-full border border-foreground bg-foreground px-2.5 py-1 active:opacity-70"
        >
          <Text className="text-xs font-t3-medium text-card">
            {providerDisplayLabel(undefined, props.selectedProvider)} · 0%
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function MobileStorageUsageBar(props: {
  readonly title: string;
  readonly totalLabel: string;
  readonly items: ReadonlyArray<MobileBarItem>;
  readonly emptyLabel: string;
}) {
  const hasSelection = props.items.some((item) => item.selected === true);

  return (
    <View className="gap-2.5">
      <View className="flex-row items-baseline justify-between gap-3">
        <Text className="text-sm font-t3-medium text-foreground">{props.title}</Text>
        <Text className="text-xs text-foreground-muted" style={{ fontVariant: ["tabular-nums"] }}>
          {props.totalLabel}
        </Text>
      </View>

      {props.items.length === 0 ? (
        <View className="h-5 justify-center rounded-md border border-border bg-subtle-strong px-2.5">
          <Text className="text-xs text-foreground-muted">{props.emptyLabel}</Text>
        </View>
      ) : (
        <>
          <View className="h-5 w-full flex-row gap-[1px] overflow-hidden rounded-md border border-border bg-subtle-strong p-[1px]">
            {props.items.map((item) => (
              <View
                key={item.key}
                className={cn(
                  "h-full min-w-[4px]",
                  BAR_SLOT_CLASS[item.colorSlot],
                  hasSelection && !item.selected && "opacity-30",
                )}
                style={{ width: `${item.fraction * 100}%` }}
              />
            ))}
          </View>
          <View className="flex-row flex-wrap gap-y-2">
            {props.items.map((item) => {
              const dimmed = hasSelection && !item.selected;
              const body = (
                <View className={cn("gap-0.5 pr-3", dimmed && "opacity-45")}>
                  <View className="flex-row items-center gap-1.5">
                    <View
                      className={cn("size-2.5 rounded-[3px]", BAR_SLOT_CLASS[item.colorSlot])}
                    />
                    <Text
                      className={cn(
                        "shrink text-xs text-foreground",
                        item.selected && "font-t3-medium",
                      )}
                      numberOfLines={1}
                    >
                      {item.label}
                    </Text>
                  </View>
                  <Text
                    className="text-xs text-foreground-muted"
                    style={{ fontVariant: ["tabular-nums"] }}
                  >
                    {formatTokenCount(item.tokens)} · {formatPercent(item.fraction)}
                  </Text>
                </View>
              );
              return item.onPress ? (
                <Pressable
                  key={item.key}
                  accessibilityRole="button"
                  accessibilityLabel={`${item.label}, ${formatTokenCount(item.tokens)}, ${formatPercent(item.fraction)}`}
                  accessibilityState={{ selected: item.selected }}
                  onPress={item.onPress}
                  className="min-h-11 w-1/2 justify-center active:opacity-70"
                >
                  {body}
                </Pressable>
              ) : (
                <View key={item.key} className="w-1/2">
                  {body}
                </View>
              );
            })}
          </View>
        </>
      )}
    </View>
  );
}

export function MobileCacheAndAdeSummary(props: {
  readonly analytics: OrchestrationUsageAnalyticsWindow;
  readonly providerBreakdowns?: ReadonlyArray<ProviderUsageBarSegment>;
  readonly selectedProvider?: ProviderDriverKind | null;
  readonly onSelectProvider?: (next: ProviderDriverKind | null) => void;
}) {
  const isControlled = props.onSelectProvider !== undefined;
  const [internalProvider, setInternalProvider] = useState<ProviderDriverKind | null>(null);
  const selectedProvider = isControlled ? (props.selectedProvider ?? null) : internalProvider;
  const onSelectProvider = isControlled ? props.onSelectProvider! : setInternalProvider;

  const derivedProviders = useMemo(
    () => props.providerBreakdowns ?? providerUsageBarSegments(props.analytics),
    [props.analytics, props.providerBreakdowns],
  );
  const scopedAnalytics = useMemo(
    () =>
      isControlled
        ? props.analytics
        : selectProviderUsageAnalytics(props.analytics, selectedProvider),
    [isControlled, props.analytics, selectedProvider],
  );

  const cache = useMemo(() => cacheEfficiencySummary(scopedAnalytics), [scopedAnalytics]);
  const ade = useMemo(() => adeInjectionSummary(scopedAnalytics), [scopedAnalytics]);
  const peakAde = Math.max(1, ...ade.rows.map((row) => row.tokens));
  const providersWithAde = useMemo(
    () => derivedProviders.filter((entry) => entry.adeTokens > 0),
    [derivedProviders],
  );
  const selectedLabel =
    selectedProvider === null ? null : providerDisplayLabel(undefined, selectedProvider);

  return (
    <View className="gap-4">
      {!isControlled && derivedProviders.length > 1 ? (
        <View className="border-t border-separator pt-4">
          <MobileProviderFilterPills
            providers={derivedProviders}
            selectedProvider={selectedProvider}
            onSelectProvider={onSelectProvider}
          />
        </View>
      ) : null}

      <View className="gap-2 border-t border-separator pt-4">
        <View className="flex-row items-baseline justify-between gap-2">
          <Text className="text-sm font-t3-medium text-foreground">
            {selectedLabel ? `Cache usage · ${selectedLabel}` : "Cache usage"}
          </Text>
          <Text className="text-xs text-foreground-muted">{cache.sourceLabel}</Text>
        </View>
        <Text
          className="text-xl font-t3-bold text-foreground"
          style={{ fontVariant: ["tabular-nums"] }}
        >
          {cache.totalTokens > 0 ? `${formatPercent(cache.hitRate)} hit rate` : "—"}
        </Text>
        {cache.totalTokens > 0 ? (
          <Text
            className="text-xs leading-normal text-foreground-muted"
            style={{ fontVariant: ["tabular-nums"] }}
          >
            {formatTokenCount(cache.cachedInputTokens)} cached reads ·{" "}
            {formatTokenCount(cache.cacheWriteTokens)} cache writes ·{" "}
            {formatTokenCount(cache.freshInputTokens)} fresh input
            {cache.estimatedTurns > 0
              ? ` (${cache.estimatedTurns.toLocaleString()} estimated ${cache.estimatedTurns === 1 ? "turn" : "turns"})`
              : ""}
          </Text>
        ) : null}
        {derivedProviders.length > 1 ? (
          <View className="mt-1 gap-1.5 border-t border-separator/70 pt-2.5">
            <View className="flex-row items-center justify-between gap-2">
              <Text className="text-2xs font-t3-medium text-foreground-muted">By provider</Text>
              {selectedProvider !== null ? (
                <Pressable
                  accessibilityRole="button"
                  hitSlop={{ top: 14, bottom: 14, left: 10, right: 10 }}
                  onPress={() => onSelectProvider(null)}
                  className="active:opacity-70"
                >
                  <Text className="text-2xs font-t3-medium text-foreground">Show all</Text>
                </Pressable>
              ) : null}
            </View>
            {derivedProviders.map((entry) => {
              const selected = selectedProvider === entry.provider;
              const dimmed = selectedProvider !== null && !selected;
              return (
                <Pressable
                  key={entry.provider}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => onSelectProvider(selected ? null : entry.provider)}
                  className={cn(
                    "min-h-11 flex-row items-center justify-between gap-2 rounded-md px-1.5 py-1.5 active:opacity-70",
                    selected && "bg-subtle-strong",
                    dimmed && "opacity-55",
                  )}
                >
                  <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
                    <View className={cn("size-2 rounded-[2px]", BAR_SLOT_CLASS[entry.colorSlot])} />
                    <Text
                      className={cn("shrink text-xs text-foreground", selected && "font-t3-medium")}
                      numberOfLines={1}
                    >
                      {entry.label}
                    </Text>
                  </View>
                  <Text
                    className="text-xs text-foreground-muted"
                    style={{ fontVariant: ["tabular-nums"] }}
                  >
                    {formatPercent(entry.hitRate)} hit · {formatTokenCount(entry.cachedInputTokens)}{" "}
                    / {formatTokenCount(entry.totalInputTokens)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}
      </View>

      <View className="gap-2.5 border-t border-separator pt-4">
        <View className="flex-row items-baseline justify-between gap-2">
          <Text className="text-sm font-t3-medium text-foreground">
            {selectedLabel ? `ADE prompt injections · ${selectedLabel}` : "ADE prompt injections"}
          </Text>
          <Text className="text-xs text-foreground-muted">{ade.sourceLabel}</Text>
        </View>
        <Text
          className="text-base font-t3-medium text-foreground"
          style={{ fontVariant: ["tabular-nums"] }}
        >
          {ade.totalTokens > 0
            ? `~${formatTokenCount(ade.totalTokens)} tokens (${formatPercent(ade.shareOfInput)} of input)`
            : "—"}
        </Text>
        {ade.totalTokens > 0 ? (
          <View className="gap-2">
            {ade.rows.map((row, index) => (
              <View key={row.key} className="gap-1">
                <View className="flex-row items-baseline justify-between gap-2">
                  <Text className="shrink text-xs text-foreground" numberOfLines={1}>
                    {row.label}
                  </Text>
                  <Text
                    className="text-xs text-foreground-muted"
                    style={{ fontVariant: ["tabular-nums"] }}
                  >
                    {formatTokenCount(row.tokens)}
                  </Text>
                </View>
                <View className="h-1 w-full overflow-hidden rounded-full bg-subtle-strong">
                  <View
                    className={cn(
                      "h-full rounded-full",
                      row.tokens === 0
                        ? "bg-transparent"
                        : index === 0
                          ? "bg-[#d9a93a]"
                          : "bg-[#d9a93a]/55",
                    )}
                    style={{
                      width:
                        row.tokens === 0 ? "0%" : `${Math.max(4, (row.tokens / peakAde) * 100)}%`,
                    }}
                  />
                </View>
              </View>
            ))}
          </View>
        ) : null}
        {providersWithAde.length > 1 ? (
          <View className="mt-1 gap-1.5 border-t border-separator/70 pt-2.5">
            <View className="flex-row items-center justify-between gap-2">
              <Text className="text-2xs font-t3-medium text-foreground-muted">By provider</Text>
              {selectedProvider !== null ? (
                <Pressable
                  accessibilityRole="button"
                  hitSlop={{ top: 14, bottom: 14, left: 10, right: 10 }}
                  onPress={() => onSelectProvider(null)}
                  className="active:opacity-70"
                >
                  <Text className="text-2xs font-t3-medium text-foreground">Show all</Text>
                </Pressable>
              ) : null}
            </View>
            {providersWithAde.map((entry) => {
              const selected = selectedProvider === entry.provider;
              const dimmed = selectedProvider !== null && !selected;
              return (
                <Pressable
                  key={entry.provider}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => onSelectProvider(selected ? null : entry.provider)}
                  className={cn(
                    "min-h-11 flex-row items-center justify-between gap-2 rounded-md px-1.5 py-1.5 active:opacity-70",
                    selected && "bg-subtle-strong",
                    dimmed && "opacity-55",
                  )}
                >
                  <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
                    <View className={cn("size-2 rounded-[2px]", BAR_SLOT_CLASS[entry.colorSlot])} />
                    <Text
                      className={cn("shrink text-xs text-foreground", selected && "font-t3-medium")}
                      numberOfLines={1}
                    >
                      {entry.label}
                    </Text>
                  </View>
                  <Text
                    className="text-xs text-foreground-muted"
                    style={{ fontVariant: ["tabular-nums"] }}
                  >
                    ~{formatTokenCount(entry.adeTokens)} · {formatPercent(entry.adeShareOfInput)} of
                    input
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}
      </View>
    </View>
  );
}

export function MobileUsageAnalyticsSection(props: {
  readonly environments: ReadonlyArray<ProjectStatisticsEnvironmentState>;
  readonly overviews: ReadonlyArray<ProjectOverview>;
  readonly onOpenProject: (ref: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }) => void;
}) {
  const [windowKey, setWindowKey] = useState<UsageAnalyticsWindowKey>("last30Days");
  const [selectedProvider, setSelectedProvider] = useState<ProviderDriverKind | null>(null);
  const mergedAnalytics = useMemo(
    () => mergeUsageAnalytics(props.environments, props.overviews, windowKey),
    [props.environments, props.overviews, windowKey],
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
    () => projectUsageBarSegments(props.overviews, windowKey, 5, selectedProvider),
    [props.overviews, windowKey, selectedProvider],
  );
  const agentSegments = useMemo(
    () => agentUsageBarSegments(props.environments, windowKey, 5, selectedProvider),
    [props.environments, windowKey, selectedProvider],
  );
  const agentTotalTokens = useMemo(
    () => agentSegments.reduce((sum, segment) => sum + segment.tokens, 0),
    [agentSegments],
  );
  const categorySegments = useMemo(
    () => categoryUsageBarSegments(scopedAnalytics),
    [scopedAnalytics],
  );
  const mergedCache = useMemo(() => cacheEfficiencySummary(mergedAnalytics), [mergedAnalytics]);
  const scopedCache = useMemo(() => cacheEfficiencySummary(scopedAnalytics), [scopedAnalytics]);
  const selectedLabel =
    selectedProvider === null ? null : providerDisplayLabel(undefined, selectedProvider);
  const scopedTotalLabel =
    scopedCache.totalTokens > 0
      ? `${formatTokenCount(scopedCache.totalTokens)} tokens`
      : "No usage yet";
  const allProvidersTotalLabel =
    mergedCache.totalTokens > 0
      ? `${formatTokenCount(mergedCache.totalTokens)} tokens`
      : "No usage yet";

  return (
    <SettingsSection title="Usage analytics" card>
      <View className="gap-4 p-4">
        <View className="flex-row items-center gap-2">
          {(
            [
              ["last30Days", "30 days"],
              ["allTime", "All time"],
            ] as const
          ).map(([key, label]) => {
            const active = windowKey === key;
            return (
              <Pressable
                key={key}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                hitSlop={{ top: 10, bottom: 10, left: 4, right: 4 }}
                onPress={() => setWindowKey(key)}
                className={cn(
                  "rounded-full border px-3 py-1 active:opacity-70",
                  active ? "border-foreground bg-foreground" : "border-border bg-sheet",
                )}
              >
                <Text
                  className={cn(
                    "text-xs",
                    active ? "font-t3-medium text-card" : "text-foreground-secondary",
                  )}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <MobileProviderFilterPills
          providers={providerSegments}
          selectedProvider={selectedProvider}
          onSelectProvider={setSelectedProvider}
        />

        <MobileStorageUsageBar
          title={selectedLabel ? `By project · ${selectedLabel}` : "By project"}
          totalLabel={scopedTotalLabel}
          emptyLabel={
            selectedLabel
              ? `No ${selectedLabel} project token usage in this period`
              : "No project token usage in this period"
          }
          items={projectSegments.map((segment) => ({
            key: segment.key,
            label: segment.label,
            tokens: segment.tokens,
            fraction: segment.fraction,
            colorSlot: segment.colorSlot,
            ...(segment.projectRef
              ? { onPress: () => props.onOpenProject(segment.projectRef!) }
              : {}),
          }))}
        />

        {agentSegments.length > 0 ? (
          <View className="border-t border-separator pt-4">
            <MobileStorageUsageBar
              title={selectedLabel ? `By custom agent · ${selectedLabel}` : "By custom agent"}
              totalLabel={`${formatTokenCount(agentTotalTokens)} tokens`}
              emptyLabel="No custom agent token usage recorded in this period"
              items={agentSegments.map((segment) => ({
                key: segment.key,
                label: segment.label,
                tokens: segment.tokens,
                fraction: segment.fraction,
                colorSlot: segment.colorSlot,
              }))}
            />
          </View>
        ) : null}

        {providerSegments.length > 0 ? (
          <View className="border-t border-separator pt-4">
            <MobileStorageUsageBar
              title="By provider"
              totalLabel={allProvidersTotalLabel}
              emptyLabel="No provider token usage in this period"
              items={providerSegments.map((segment) => ({
                key: segment.key,
                label: segment.label,
                tokens: segment.tokens,
                fraction: segment.fraction,
                colorSlot: segment.colorSlot,
                selected: selectedProvider === segment.provider,
                onPress: () =>
                  setSelectedProvider((current) =>
                    current === segment.provider ? null : segment.provider,
                  ),
              }))}
            />
          </View>
        ) : null}

        <View className="border-t border-separator pt-4">
          <MobileStorageUsageBar
            title={selectedLabel ? `By category · ${selectedLabel}` : "By category"}
            totalLabel={scopedTotalLabel}
            emptyLabel={
              selectedLabel
                ? `No ${selectedLabel} category usage in this period`
                : "No category usage in this period"
            }
            items={categorySegments.map((segment) => ({
              key: segment.key,
              label: segment.label,
              tokens: segment.tokens,
              fraction: segment.fraction,
              colorSlot: segment.colorSlot,
            }))}
          />
        </View>

        <MobileCacheAndAdeSummary
          analytics={scopedAnalytics}
          providerBreakdowns={providerSegments}
          selectedProvider={selectedProvider}
          onSelectProvider={setSelectedProvider}
        />
      </View>
    </SettingsSection>
  );
}
