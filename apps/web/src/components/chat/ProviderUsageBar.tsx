import type {
  EnvironmentId,
  ModelSelection,
  OrchestrationThreadActivity,
  ProviderAccountSwitchState,
  ProviderInstanceId,
  ProviderUsageResetOutcome,
  ServerProvider,
} from "@t3tools/contracts";
import { useEffect, useMemo, type ReactNode } from "react";
import { useProviderUsageStore } from "../../providerUsageStore";
import {
  ProviderUsageBadge,
  ProviderUsageBadgeDetails,
  type RenderProviderAccounts,
} from "./providerUsage/ProviderUsageBadge";
import { ProviderUsageDetails } from "./providerUsage/ProviderUsageDetails";
import { ProviderUsageAccountMeters } from "./providerUsage/UsageWindowMeters";
import {
  accountMeterWindows,
  claudePopupWindows,
  compactProviderUsageMetric,
  deriveProviderUsageReports,
  deriveProviderUsageSummaries,
  formatUsageWindowPaceDelta,
  isClaudeFableModel,
  isSessionScopedUsageDriver,
  museUsageWindows,
  providersForUsageStrip,
  providerUsageAccount,
  providerUsageBadgeTriggerOpen,
  providerUsageDetailsSide,
  providerUsageExternalLink,
  providerUsageName,
  resolveProviderUsagePlacement,
  resolveUsageWindowElapsedPercent,
  resolveUsageWindowPaceDeltaMs,
  titleCaseUsageLabel,
  usageThreshold,
  type CompactProviderUsageMetric,
  type ProviderUsageAccount,
  type ProviderUsageExternalLink,
  type ProviderUsagePlacement,
  type ProviderUsageResetCredit,
  type ProviderUsageResetCredits,
  type ProviderUsageSummary,
  type ProviderUsageWindow,
  type UsageThreshold,
} from "./providerUsage/providerUsageModel";

export {
  accountMeterWindows,
  claudePopupWindows,
  compactProviderUsageMetric,
  deriveProviderUsageReports,
  deriveProviderUsageSummaries,
  formatUsageWindowPaceDelta,
  isClaudeFableModel,
  isSessionScopedUsageDriver,
  museUsageWindows,
  providersForUsageStrip,
  providerUsageAccount,
  ProviderUsageAccountMeters,
  ProviderUsageBadgeDetails,
  providerUsageBadgeTriggerOpen,
  ProviderUsageDetails,
  providerUsageDetailsSide,
  providerUsageExternalLink,
  providerUsageName,
  resolveProviderUsagePlacement,
  resolveUsageWindowElapsedPercent,
  resolveUsageWindowPaceDeltaMs,
  titleCaseUsageLabel,
  usageThreshold,
  type CompactProviderUsageMetric,
  type ProviderUsageAccount,
  type ProviderUsageExternalLink,
  type ProviderUsagePlacement,
  type ProviderUsageResetCredit,
  type ProviderUsageResetCredits,
  type ProviderUsageSummary,
  type ProviderUsageWindow,
  type RenderProviderAccounts,
  type UsageThreshold,
};

export function ProviderUsagePlacementRow(props: {
  readonly placement: ProviderUsagePlacement;
  readonly children: ReactNode;
  readonly className?: string;
}) {
  if (props.placement === "draft-pane-top") {
    return (
      <div
        data-chat-draft-provider-usage="true"
        className={`pointer-events-none relative z-10 flex shrink-0 justify-center px-2 pt-3 sm:pt-4${
          props.className ? ` ${props.className}` : ""
        }`}
      >
        {props.children}
      </div>
    );
  }

  return (
    <div
      data-chat-footer-provider-usage="true"
      className="pointer-events-none relative z-20 flex justify-center px-2 pb-1"
    >
      {props.children}
    </div>
  );
}

export function ProviderUsageBar(props: {
  environmentId: EnvironmentId;
  providers: ReadonlyArray<ServerProvider>;
  activities: ReadonlyArray<OrchestrationThreadActivity>;
  selectedModelSelection?: ModelSelection | null;
  detailsSide?: "top" | "bottom";
  onRefreshProvider?: (provider: ServerProvider) => Promise<void>;
  onSwitchUser?: (instanceId: ProviderInstanceId) => void;
  onUseReset?: (
    provider: ServerProvider,
    creditId: string | undefined,
    idempotencyKey: string,
  ) => Promise<ProviderUsageResetOutcome>;
  renderAccounts?: RenderProviderAccounts;
  activeSwitch?: ProviderAccountSwitchState | null;
  onShowAccountSwitch?: () => void;
}) {
  const persistedByAccountKey = useProviderUsageStore((state) => state.byAccountKey);
  const recordUsage = useProviderUsageStore((state) => state.record);
  const dismissResetCredit = useProviderUsageStore((state) => state.dismissResetCredit);
  const reports = useMemo(
    () => deriveProviderUsageReports(props.providers, props.activities, props.environmentId),
    [props.activities, props.environmentId, props.providers],
  );
  useEffect(() => {
    for (const report of Object.values(reports)) {
      if (isSessionScopedUsageDriver(report.driver)) continue;
      recordUsage(report);
    }
  }, [recordUsage, reports]);
  const stripProviders = useMemo(
    () => providersForUsageStrip(props.providers, props.selectedModelSelection ?? null),
    [props.providers, props.selectedModelSelection],
  );
  const summaries = useMemo(
    () =>
      deriveProviderUsageSummaries(
        stripProviders,
        props.activities,
        persistedByAccountKey,
        Date.now(),
        props.environmentId,
      ),
    [persistedByAccountKey, props.activities, props.environmentId, stripProviders],
  );
  const compactEntries = summaries.flatMap((summary) => {
    const compactMetric = compactProviderUsageMetric(summary, props.selectedModelSelection ?? null);
    return compactMetric ? [{ summary, compactMetric }] : [];
  });
  if (compactEntries.length === 0) return null;

  return (
    <section
      aria-label="Provider usage"
      data-chat-composer-provider-usage="true"
      // `w-fit` with no wrap ran the strip straight off a phone: four providers
      // need ~412px and an iPhone portrait viewport is 390, so the last meter
      // was sliced in half. `max-w-full` bounds it to the row and `flex-wrap`
      // spills onto a second line instead of clipping, which also keeps a
      // fifth or sixth provider readable rather than invisible.
      className="pointer-events-auto mx-auto flex w-fit max-w-full shrink-0 flex-wrap items-center justify-center gap-x-1 gap-y-0.5 rounded-2xl border border-border/65 bg-background/95 px-1.5 py-1 text-caption text-muted-foreground shadow-sm backdrop-blur sm:gap-x-1.5 sm:rounded-full sm:px-2"
    >
      {compactEntries.map(({ summary, compactMetric }) => (
        <ProviderUsageBadge
          key={summary.provider.instanceId}
          summary={summary}
          compactMetric={compactMetric}
          detailsSide={props.detailsSide ?? "top"}
          {...(props.onRefreshProvider ? { onRefreshProvider: props.onRefreshProvider } : {})}
          {...(props.onSwitchUser ? { onSwitchUser: props.onSwitchUser } : {})}
          {...(props.onUseReset ? { onUseReset: props.onUseReset } : {})}
          {...(props.renderAccounts ? { renderAccounts: props.renderAccounts } : {})}
          {...(props.activeSwitch !== undefined ? { activeSwitch: props.activeSwitch } : {})}
          {...(props.onShowAccountSwitch ? { onShowAccountSwitch: props.onShowAccountSwitch } : {})}
          {...(summary.accountKey
            ? {
                onDismissResetCredit: (credit: ProviderUsageResetCredit) => {
                  if (summary.accountKey) dismissResetCredit(summary.accountKey, credit);
                },
              }
            : {})}
        />
      ))}
    </section>
  );
}
