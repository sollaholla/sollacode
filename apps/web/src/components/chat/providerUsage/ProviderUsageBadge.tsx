import type {
  ProviderAccountSwitchState,
  ProviderInstanceId,
  ProviderUsageResetOutcome,
  ServerProvider,
} from "@t3tools/contracts";
import { isSingleLoginDriver } from "@t3tools/shared/providerDriver";
import { ChevronLeftIcon } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLatestRef } from "~/hooks/useLatestRef";
import { cn } from "~/lib/utils";
import { useMediaQuery } from "../../../hooks/useMediaQuery";
import { isProviderUsageRefreshEligible } from "../../settings/providerUsageRefresh";
import { Popover, PopoverPopup, PopoverTrigger } from "../../ui/popover";
import {
  providerAccountActionSurface,
  providerCanSwitchAccount,
  providerNeedsAccountRepair,
} from "../providerAccountActions";
import { isProviderAccountSwitchActive } from "../providerAccountSwitchState";
import { ProviderInstanceIcon } from "../ProviderInstanceIcon";
import { ProviderUsageDetails } from "./ProviderUsageDetails";
import { UsageWindowElapsedOverlay, useMinuteTick } from "./UsageWindowMeters";
import {
  claudePopupWindows,
  formatUsageWindowPaceDelta,
  isSessionScopedUsageDriver,
  providerUsageAccount,
  providerUsageBadgeTriggerOpen,
  providerUsageExternalLink,
  providerUsageName,
  resolveUsageWindowElapsedPercent,
  resolveUsageWindowPaceDeltaMs,
  usageProgressClass,
  usageValueClass,
  type CompactProviderUsageMetric,
  type ProviderUsageResetCredit,
  type ProviderUsageSummary,
} from "./providerUsageModel";

/** Renders a provider's account list; `close` shuts the popup it sits in. */
export type RenderProviderAccounts = (provider: ServerProvider, close: () => void) => ReactNode;

const providerAccountsLabel = (provider: ServerProvider): string =>
  provider.driver === "claudeAgent" ? "Claude accounts" : `${providerUsageName(provider)} accounts`;

export function ProviderUsageBadgeDetails(props: {
  readonly summary: ProviderUsageSummary;
  readonly onRefreshProvider?: (provider: ServerProvider) => Promise<void>;
  readonly onSwitchUser?: (instanceId: ProviderInstanceId) => void;
  readonly onUseReset?: (
    provider: ServerProvider,
    creditId: string | undefined,
    idempotencyKey: string,
  ) => Promise<ProviderUsageResetOutcome>;
  readonly onDismissResetCredit?: (credit: ProviderUsageResetCredit) => void;
  /**
   * The provider's account list. Given, the account button shows it in place
   * of the usage, the same list the composer's account button opens.
   */
  readonly renderAccounts?: RenderProviderAccounts;
  readonly activeSwitch?: ProviderAccountSwitchState | null;
  readonly onShowAccountSwitch?: () => void;
  readonly accountView?: { readonly open: boolean; readonly setOpen: (open: boolean) => void };
  /** Closes the popup this card sits in. */
  readonly onClose?: () => void;
}) {
  const { summary, onRefreshProvider, onSwitchUser, onUseReset, onDismissResetCredit } = props;
  const [localAccountsOpen, setLocalAccountsOpen] = useState(false);
  const accountsOpen = props.accountView?.open ?? localAccountsOpen;
  const setAccountsOpen = props.accountView?.setOpen ?? setLocalAccountsOpen;
  const chooserRef = useRef<HTMLDivElement>(null);
  const usageActionRef = useRef<HTMLButtonElement>(null);
  const wasShowingAccounts = useRef(false);
  useLayoutEffect(() => {
    if (accountsOpen) chooserRef.current?.focus();
    else if (wasShowingAccounts.current) usageActionRef.current?.focus();
    wasShowingAccounts.current = accountsOpen;
  }, [accountsOpen]);
  const { provider } = summary;
  useEffect(() => {
    setAccountsOpen(false);
  }, [provider.instanceId, setAccountsOpen]);
  const name = providerUsageName(provider);
  const windows =
    provider.driver === "claudeAgent" ? claudePopupWindows(summary.windows) : summary.windows;
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const refreshInFlightRef = useRef(false);
  // Same gate the settings card applies. Offering Refresh on a provider that
  // has nothing to refresh -- Muse reports usage from its own runtime and has
  // no quota call to make -- put a red "Couldn't refresh right now" on a card
  // whose own next line said usage arrives once a turn runs (seen on a phone,
  // 2026-09-12). A control that can only fail is not a control.
  const canRefresh =
    onRefreshProvider !== undefined && isProviderUsageRefreshEligible(summary.provider);
  const staleCheckTimerRef = useRef<number | null>(null);
  const clearStaleCheckTimer = () => {
    if (staleCheckTimerRef.current !== null) {
      window.clearTimeout(staleCheckTimerRef.current);
      staleCheckTimerRef.current = null;
    }
  };
  useEffect(() => {
    clearStaleCheckTimer();
    setRefreshError(null);
  }, [summary.reportedAt]);
  useEffect(() => () => clearStaleCheckTimer(), []);
  // Read at await-resolution time, not render time: the closure above captures
  // the summary from the render that created it, which is by definition the
  // pre-refresh one.
  const summaryReportedAtRef = useLatestRef(summary.reportedAt);
  const refreshUsage = async () => {
    if (!onRefreshProvider || !canRefresh || refreshInFlightRef.current) return;
    refreshInFlightRef.current = true;
    clearStaleCheckTimer();
    setIsRefreshing(true);
    setRefreshError(null);
    // A refresh whose probe fails resolves successfully and re-publishes the
    // SAME reading with its old timestamp, so the button spun, the card did
    // not move, and nothing said why. Compare after React commits the store update.
    const reportedAtBefore = summary.reportedAt;
    try {
      await onRefreshProvider(provider);
      if (reportedAtBefore !== null) {
        staleCheckTimerRef.current = window.setTimeout(() => {
          staleCheckTimerRef.current = null;
          if (summaryReportedAtRef.current === reportedAtBefore) {
            setRefreshError(
              "The provider returned the same reading, so its usage is still as old as the timestamp above. Its CLI may not be reporting usage right now.",
            );
          }
        }, 150);
      }
    } catch {
      setRefreshError(
        "Couldn’t refresh right now. Showing the last confirmed usage while Solla Code retries.",
      );
    } finally {
      refreshInFlightRef.current = false;
      setIsRefreshing(false);
    }
  };

  const canSwitchThisProvider = providerCanSwitchAccount(provider);
  const isSingleLogin = isSingleLoginDriver(provider.driver);
  const canFinishSignIn =
    props.activeSwitch?.instanceId === provider.instanceId &&
    isProviderAccountSwitchActive(props.activeSwitch) &&
    props.onShowAccountSwitch !== undefined;
  // One login at a time leaves nothing else to do while it signs in, so the
  // button goes straight back to that. Claude's list has its other accounts.
  const renderAccounts =
    providerAccountActionSurface(provider, "choose") === "claude" ||
    (isSingleLogin && (accountsOpen || !canFinishSignIn))
      ? props.renderAccounts
      : undefined;
  if (renderAccounts && accountsOpen) {
    return (
      <div
        ref={chooserRef}
        role="region"
        aria-label={providerAccountsLabel(provider)}
        tabIndex={-1}
        data-provider-usage-accounts
        className="flex w-full min-w-0 flex-col gap-2.5 outline-none"
      >
        <button
          type="button"
          aria-label="Back to usage details"
          onClick={() => setAccountsOpen(false)}
          className="relative -ml-1 flex items-center gap-1 self-start rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:after:absolute pointer-coarse:after:-inset-2"
        >
          <ChevronLeftIcon className="size-3.5" aria-hidden />
          Usage
        </button>
        {renderAccounts(provider, props.onClose ?? (() => setAccountsOpen(false)))}
      </div>
    );
  }

  return (
    <div data-provider-usage-card-count="1" className="w-full min-w-0">
      <section data-provider-usage-card={name} data-provider-instance-id={provider.instanceId}>
        <ProviderUsageDetails
          name={name}
          scope={isSessionScopedUsageDriver(provider.driver) ? "session" : "account"}
          state={summary.state}
          windows={[...windows]}
          reportedAt={summary.reportedAt}
          {...(summary.message ? { message: summary.message } : {})}
          resetCredits={summary.resetCredits ?? null}
          account={providerUsageAccount(provider)}
          switchAccountButtonRef={usageActionRef}
          switchAccountLabel={
            canFinishSignIn && !renderAccounts
              ? "Finish signing in"
              : provider.driver === "deepcode" || (renderAccounts && !isSingleLogin)
                ? "Switch account"
                : renderAccounts && !canSwitchThisProvider
                  ? "Accounts"
                  : providerNeedsAccountRepair(provider)
                    ? "Repair sign-in"
                    : provider.auth.status === "unauthenticated"
                      ? "Sign in"
                      : renderAccounts
                        ? "Switch account"
                        : "Switch user"
          }
          externalUsageLink={providerUsageExternalLink(provider.driver)}
          isRefreshing={isRefreshing}
          refreshError={refreshError}
          {...(canRefresh ? { onRefresh: () => void refreshUsage() } : {})}
          {...(renderAccounts
            ? { onSwitchUser: () => setAccountsOpen(true) }
            : canFinishSignIn
              ? {
                  onSwitchUser: () => {
                    props.onClose?.();
                    props.onShowAccountSwitch?.();
                  },
                }
              : onSwitchUser && canSwitchThisProvider
                ? { onSwitchUser: () => onSwitchUser(provider.instanceId) }
                : {})}
          {...(onUseReset
            ? {
                onUseReset: (creditId: string | undefined, idempotencyKey: string) =>
                  onUseReset(provider, creditId, idempotencyKey),
              }
            : {})}
          {...(onDismissResetCredit ? { onDismissResetCredit } : {})}
        />
      </section>
    </div>
  );
}

export function ProviderUsageBadge({
  summary,
  compactMetric,
  detailsSide,
  onRefreshProvider,
  onSwitchUser,
  onUseReset,
  onDismissResetCredit,
  renderAccounts,
  activeSwitch,
  onShowAccountSwitch,
}: {
  summary: ProviderUsageSummary;
  compactMetric: CompactProviderUsageMetric;
  renderAccounts?: RenderProviderAccounts;
  activeSwitch?: ProviderAccountSwitchState | null;
  onShowAccountSwitch?: () => void;
  detailsSide: "top" | "bottom";
  onRefreshProvider?: (provider: ServerProvider) => Promise<void>;
  onSwitchUser?: (instanceId: ProviderInstanceId) => void;
  onUseReset?: (
    provider: ServerProvider,
    creditId: string | undefined,
    idempotencyKey: string,
  ) => Promise<ProviderUsageResetOutcome>;
  onDismissResetCredit?: (credit: ProviderUsageResetCredit) => void;
}) {
  const nowMs = useMinuteTick();
  const [open, setOpen] = useState(false);
  const [accountsOpen, setAccountsOpen] = useState(false);
  const setPopupOpen = (next: boolean) => {
    if (!next) setAccountsOpen(false);
    setOpen(next);
  };
  const hoverCapable = useMediaQuery("(hover: hover) and (pointer: fine)");
  const triggerOpen = providerUsageBadgeTriggerOpen(hoverCapable);
  const { provider } = summary;
  const name = providerUsageName(provider);
  const usageDetailsLabel =
    provider.driver === "claudeAgent"
      ? "Claude usage details"
      : `${name} ${isSessionScopedUsageDriver(provider.driver) ? "session" : "account"} usage details`;
  const compactUsedPercent = compactMetric.window?.usedPercent ?? null;
  const compactRoundedUsedPercent =
    compactUsedPercent === null ? null : Math.round(compactUsedPercent);
  const compactElapsedPercent = resolveUsageWindowElapsedPercent({
    resetAt: compactMetric.window?.resetAt ?? null,
    windowDurationMs: compactMetric.window?.windowDurationMs ?? null,
    nowMs,
  });
  const compactPaceDelta = formatUsageWindowPaceDelta(
    resolveUsageWindowPaceDeltaMs({
      usedPercent: compactUsedPercent,
      resetAt: compactMetric.window?.resetAt ?? null,
      windowDurationMs: compactMetric.window?.windowDurationMs ?? null,
      nowMs,
    }),
  );
  const compactUsageLabel = `${name} ${compactMetric.label}`;
  const compactStatus =
    compactRoundedUsedPercent === null
      ? (compactMetric.window?.detail ?? "not reported")
      : `${compactRoundedUsedPercent}% used`;
  // The overlay encodes pace visually; state it in text too, so the comparison
  // is available to screen readers and on hover rather than by color alone.
  const compactStatusWithPace =
    compactElapsedPercent === null
      ? compactStatus
      : `${compactStatus}, ${Math.round(compactElapsedPercent)}% of the window elapsed${
          compactPaceDelta === null ? "" : `, ${compactPaceDelta}`
        }`;
  return (
    <Popover open={open} onOpenChange={setPopupOpen}>
      <PopoverTrigger
        openOnHover={triggerOpen.openOnHover && !accountsOpen}
        delay={150}
        closeDelay={150}
        aria-label={`Show ${usageDetailsLabel}; ${compactUsageLabel}: ${compactStatusWithPace}`}
        data-provider-usage-compact-driver={provider.driver}
        className="relative flex min-h-6 shrink-0 items-center justify-center gap-1 rounded-full px-0.5 outline-none pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring sm:gap-1.5 sm:px-1"
      >
        <ProviderInstanceIcon
          driverKind={provider.driver}
          displayName={name}
          accentColor={provider.accentColor}
          className="size-4"
          iconClassName="size-3.5"
        />
        <span
          className={`font-medium tabular-nums ${
            compactUsedPercent === null
              ? "text-muted-foreground"
              : usageValueClass(compactUsedPercent)
          }`}
        >
          {compactRoundedUsedPercent === null
            ? compactMetric.window?.detail === "Not reported"
              ? "—"
              : (compactMetric.window?.detail ?? "—")
            : `${compactRoundedUsedPercent}%`}
        </span>
        {compactUsedPercent !== null && compactRoundedUsedPercent !== null ? (
          <span
            aria-hidden="true"
            // Narrowed rather than hidden below sm: the bar carries the pace
            // overlay, which the percentage alone does not say.
            className="relative h-1 w-5 overflow-hidden rounded-full bg-foreground/10 sm:w-8"
          >
            <span
              className={`block h-full rounded-full ${usageProgressClass(compactUsedPercent)}`}
              style={{ width: `${compactUsedPercent}%` }}
            />
            {compactElapsedPercent === null ? null : (
              <UsageWindowElapsedOverlay elapsedPercent={compactElapsedPercent} />
            )}
          </span>
        ) : null}
      </PopoverTrigger>
      <PopoverPopup
        align="start"
        side={detailsSide}
        sideOffset={8}
        aria-label={accountsOpen ? providerAccountsLabel(provider) : usageDetailsLabel}
        className="w-[min(22rem,calc(100vw-1rem))] border border-gold-500/30 bg-popover shadow-[0_24px_64px_-24px_rgba(0,0,0,0.75),0_0_0_1px_color-mix(in_srgb,var(--gold-500)_6%,transparent)]"
        viewportClassName={cn(
          "max-h-[min(36rem,calc(100dvh-2rem),var(--available-height,100dvh))]",
          accountsOpen ? "p-3" : "p-4",
        )}
      >
        <ProviderUsageBadgeDetails
          summary={summary}
          {...(onRefreshProvider ? { onRefreshProvider } : {})}
          {...(onSwitchUser
            ? {
                // Switching account opens the account screen behind this
                // popup, so the popup has to get out of the way: left open it
                // covers the very form it just sent the person to.
                onSwitchUser: (instanceId: ProviderInstanceId) => {
                  setPopupOpen(false);
                  onSwitchUser(instanceId);
                },
              }
            : {})}
          {...(onUseReset ? { onUseReset } : {})}
          {...(onDismissResetCredit ? { onDismissResetCredit } : {})}
          {...(renderAccounts ? { renderAccounts } : {})}
          {...(activeSwitch !== undefined ? { activeSwitch } : {})}
          {...(onShowAccountSwitch ? { onShowAccountSwitch } : {})}
          accountView={{ open: accountsOpen, setOpen: setAccountsOpen }}
          onClose={() => setPopupOpen(false)}
        />
      </PopoverPopup>
    </Popover>
  );
}
