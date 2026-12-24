import type { ProviderUsageResetOutcome } from "@t3tools/contracts";
import { ExternalLinkIcon, RefreshCwIcon, UserRoundIcon } from "lucide-react";
import { type Ref, useState } from "react";
import { randomUUID } from "../../../lib/utils";
import { RedactedInlineText, RedactedSensitiveText } from "../../settings/RedactedSensitiveText";
import { Button } from "../../ui/button";
import { UsageWindowProgressLine, useMinuteTick } from "./UsageWindowMeters";
import {
  formatRemaining,
  formatReportedAt,
  formatReset,
  formatUsageWindowPaceDelta,
  resolveUsageWindowElapsedPercent,
  resolveUsageWindowPaceDeltaMs,
  titleCaseUsageLabel,
  usageDetail,
  usageResetOutcomeResult,
  usageValueClass,
  type ProviderUsageAccount,
  type ProviderUsageExternalLink,
  type ProviderUsageResetCredit,
  type ProviderUsageResetCredits,
  type ProviderUsageSummary,
} from "./providerUsageModel";

const USAGE_CARD_ACTION_CLASS =
  "inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-[var(--line)] bg-surface-row px-2.5 font-medium text-caption text-foreground/80 transition-[background-color,border-color,color] duration-150 hover:border-gold-500/50 hover:bg-gold-500/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold-500/40 disabled:cursor-wait disabled:opacity-60";

export function ProviderUsageDetails({
  name,
  state,
  windows,
  reportedAt,
  onRefresh,
  isRefreshing = false,
  refreshError = null,
  onSwitchUser,
  switchAccountLabel = "Switch user",
  switchAccountButtonRef,
  resetCredits = null,
  onUseReset,
  onDismissResetCredit,
  externalUsageLink = null,
  creditsOnly = false,
  account = null,
  message,
  scope = "account",
}: Pick<ProviderUsageSummary, "state" | "windows" | "reportedAt" | "message"> & {
  name: string;
  scope?: "account" | "session";
  /** Whose quota this is. Blurred until the reader asks for it. */
  account?: ProviderUsageAccount | null;
  /** Skip the header and window bars; render only reset credits and the external link. */
  creditsOnly?: boolean;
  onRefresh?: () => void;
  isRefreshing?: boolean;
  refreshError?: string | null;
  onSwitchUser?: () => void;
  switchAccountLabel?: string;
  switchAccountButtonRef?: Ref<HTMLButtonElement>;
  resetCredits?: ProviderUsageResetCredits | null;
  externalUsageLink?: ProviderUsageExternalLink | null;
  onUseReset?: (
    creditId: string | undefined,
    idempotencyKey: string,
  ) => Promise<ProviderUsageResetOutcome>;
  onDismissResetCredit?: (credit: ProviderUsageResetCredit) => void;
}) {
  const nowMs = useMinuteTick();
  const [pendingResetAttempt, setPendingResetAttempt] = useState<{
    readonly credit: ProviderUsageResetCredit;
    readonly idempotencyKey: string;
  } | null>(null);
  const [resetRequestState, setResetRequestState] = useState<
    | { readonly status: "idle"; readonly message: null }
    | { readonly status: "loading"; readonly message: null }
    | { readonly status: "success" | "error"; readonly message: string }
  >({ status: "idle", message: null });
  const confirmUsageReset = () => {
    if (!onUseReset || !pendingResetAttempt || resetRequestState.status === "loading") return;
    setResetRequestState({ status: "loading", message: null });
    void onUseReset(
      pendingResetAttempt.credit.id ?? undefined,
      pendingResetAttempt.idempotencyKey,
    ).then(
      (outcome) => {
        if (outcome !== "nothingToReset") {
          onDismissResetCredit?.(pendingResetAttempt.credit);
        }
        setResetRequestState(usageResetOutcomeResult(outcome));
        setPendingResetAttempt(null);
      },
      () => {
        setResetRequestState({
          status: "error",
          message: "Usage reset was not confirmed. Retry to safely check the same request.",
        });
      },
    );
  };
  const hasUsage = windows.length > 0;
  const visibleState = isRefreshing ? "loading" : state;
  // Deliberately read `state`, not `visibleState`: a refresh must not add,
  // remove or relabel this badge. Every one of those reflows the header and
  // shoves the numbers underneath it around, which is the whole reason the
  // refresh lives in a corner instead of over the figures it is updating.
  const statusLabel =
    state === "stale"
      ? "Stale"
      : state === "unavailable"
        ? "Unavailable"
        : state === "unsupported"
          ? "Unsupported"
          : null;
  return (
    <div
      // Fills whichever container it is placed in rather than carrying its own
      // fixed width. The popover wrapper is `w-80`, so a `w-72` here left 32px
      // of dead space down the right-hand side on top of the viewport padding,
      // making the card look badly misaligned. In settings it was likewise
      // narrower than the section holding it.
      className="w-full"
      data-provider-usage-state={visibleState}
      aria-busy={isRefreshing || undefined}
    >
      {creditsOnly ? null : (
        <>
          <header className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <h3 className="shrink-0 whitespace-nowrap font-semibold text-body text-foreground leading-tight tracking-[-0.01em]">
              {name} usage
            </h3>
            <div className="flex shrink-0 items-center gap-1.5">
              {statusLabel ? (
                <span
                  className={`inline-flex h-6 shrink-0 items-center whitespace-nowrap rounded-full px-2 font-medium text-caption ${
                    state === "stale"
                      ? "bg-amber-500/12 text-amber-800 dark:text-amber-300"
                      : "bg-foreground/6 text-muted-foreground"
                  }`}
                >
                  {statusLabel}
                </span>
              ) : null}
              {onRefresh ? (
                <button
                  type="button"
                  onClick={onRefresh}
                  disabled={isRefreshing}
                  aria-label={`Refresh ${name} usage`}
                  aria-busy={isRefreshing}
                  className={USAGE_CARD_ACTION_CLASS}
                >
                  <RefreshCwIcon
                    className={`size-3 ${isRefreshing ? "animate-spin" : ""}`}
                    aria-hidden
                  />
                  <span>Refresh</span>
                </button>
              ) : null}
              {onSwitchUser ? (
                <button
                  type="button"
                  ref={switchAccountButtonRef}
                  onClick={onSwitchUser}
                  className={USAGE_CARD_ACTION_CLASS}
                >
                  <UserRoundIcon className="size-3" aria-hidden />
                  <span>{switchAccountLabel}</span>
                </button>
              ) : null}
            </div>
            <p className="mt-0.5 w-full basis-full text-caption text-muted-foreground leading-snug">
              {reportedAt
                ? `${state === "stale" ? "Last reported" : "Reported"} ${formatReportedAt(reportedAt)}`
                : scope === "session"
                  ? "Session usage"
                  : "Account-level provider usage"}
            </p>
            {account ? (
              <div className="flex w-full min-w-0 basis-full flex-wrap items-center gap-1.5 text-caption text-muted-foreground leading-snug">
                <UserRoundIcon className="size-3 shrink-0" aria-hidden />
                {account.email || account.label ? (
                  <RedactedSensitiveText
                    value={account.email ?? account.label}
                    ariaLabel={`${name} account`}
                    revealTooltip="Reveal account"
                    confirmationMode="inline"
                    hideTooltip="Hide account"
                    confirmationMessage="Reveal the signed-in account? Make sure nobody else can see your screen."
                    className="truncate"
                  />
                ) : null}
                {account.type ? (
                  <span className="shrink-0 truncate text-muted-foreground/80">
                    {account.email || account.label ? `· ${account.type}` : account.type}
                  </span>
                ) : null}
              </div>
            ) : null}
          </header>
          {refreshError ? (
            <p
              className="mt-2 rounded-[8px] border border-red-500/30 bg-red-500/8 px-2.5 py-1.5 text-caption text-red-700 leading-snug dark:text-red-300"
              role="alert"
            >
              <RedactedInlineText text={refreshError} />
            </p>
          ) : null}
          {message && hasUsage ? (
            <p className="mt-2 text-[11.5px] text-muted-foreground leading-snug">
              <RedactedInlineText text={message} />
            </p>
          ) : null}
          {hasUsage ? (
            <ul className="mt-3 space-y-2" aria-label={`${name} usage windows`}>
              {windows.map((window) => {
                const reset = formatReset(window.resetAt);
                const remaining = formatRemaining(window.resetAt, nowMs);
                const detail = usageDetail(window);
                const elapsedPercent = resolveUsageWindowElapsedPercent({
                  resetAt: window.resetAt,
                  windowDurationMs: window.windowDurationMs,
                  nowMs,
                });
                const paceDelta = formatUsageWindowPaceDelta(
                  resolveUsageWindowPaceDeltaMs({
                    usedPercent: window.usedPercent,
                    resetAt: window.resetAt,
                    windowDurationMs: window.windowDurationMs,
                    nowMs,
                  }),
                );
                const paceDescription =
                  elapsedPercent === null
                    ? null
                    : `${Math.round(window.usedPercent ?? 0)}% used · ${Math.round(elapsedPercent)}% of the window elapsed${paceDelta === null ? "" : ` · ${paceDelta}`}`;
                return (
                  <li
                    key={window.key}
                    className="rounded-[10px] border border-[var(--line)] bg-surface-row/60 px-3 py-2.5"
                  >
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                      <span className="min-w-0 break-words font-medium text-[12.5px] text-foreground leading-snug">
                        {titleCaseUsageLabel(window.label)}
                      </span>
                      <span
                        className={`shrink-0 whitespace-nowrap font-mono text-[12px] tabular-nums ${
                          window.usedPercent === null
                            ? "text-muted-foreground"
                            : usageValueClass(window.usedPercent)
                        }`}
                      >
                        {detail}
                      </span>
                    </div>
                    {window.description ? (
                      <p className="mt-1 text-caption text-muted-foreground leading-snug">
                        {window.description}
                      </p>
                    ) : null}
                    {window.usedPercent !== null ? (
                      <div className="mt-2">
                        <UsageWindowProgressLine
                          name={name}
                          window={{ ...window, usedPercent: window.usedPercent }}
                          elapsedPercent={elapsedPercent}
                          paceDelta={paceDelta}
                          paceDescription={paceDescription}
                        />
                      </div>
                    ) : null}
                    {reset ? (
                      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-caption text-muted-foreground tabular-nums">
                        <span>{remaining ?? ""}</span>
                        <span className="whitespace-nowrap">Resets {reset}</span>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mt-3 rounded-[10px] border border-[var(--line)] border-dashed px-3 py-3 text-center text-[11.5px] text-muted-foreground leading-snug">
              {message ? (
                <RedactedInlineText text={message} />
              ) : state === "unsupported" ? (
                "This provider does not expose account usage."
              ) : (
                "Usage has not been reported for this provider account yet."
              )}
            </p>
          )}
        </>
      )}
      {resetCredits ? (
        <section
          className="mt-4 border-[var(--line)] border-t pt-3"
          aria-label={`${name} usage resets`}
        >
          <div className="flex items-center justify-between gap-3">
            <div>
              <h4 className="font-medium text-[12.5px] text-foreground">Usage limit resets</h4>
              <p className="mt-0.5 text-caption text-muted-foreground tabular-nums">
                {resetCredits.availableCount} available
              </p>
            </div>
          </div>
          <ul className="mt-2 space-y-2">
            {resetCredits.credits.map((credit, index) => {
              const expires = formatReset(credit.expiresAt);
              return (
                <li
                  key={credit.id ?? `next-reset-${index}`}
                  className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-[10px] border border-[var(--line)] bg-surface-row/60 px-3 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-foreground text-xs">
                      {credit.title}
                    </div>
                    <div className="mt-0.5 text-caption text-muted-foreground">
                      {expires ? `Expires ${expires}` : (credit.description ?? "Ready to redeem")}
                    </div>
                  </div>
                  {onUseReset ? (
                    pendingResetAttempt &&
                    (pendingResetAttempt.credit.id !== null
                      ? pendingResetAttempt.credit.id === credit.id
                      : pendingResetAttempt.credit.title === credit.title) ? (
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={resetRequestState.status === "loading"}
                          onClick={() => setPendingResetAttempt(null)}
                        >
                          Cancel
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={resetRequestState.status === "loading"}
                          onClick={confirmUsageReset}
                        >
                          {resetRequestState.status === "loading" ? "Using…" : "Confirm"}
                        </Button>
                      </div>
                    ) : (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={resetRequestState.status === "loading"}
                        onClick={() => {
                          setPendingResetAttempt({ credit, idempotencyKey: randomUUID() });
                          setResetRequestState({ status: "idle", message: null });
                        }}
                      >
                        Use reset
                      </Button>
                    )
                  ) : null}
                </li>
              );
            })}
          </ul>
          {resetRequestState.message ? (
            <p
              className={`mt-2 text-xs ${
                resetRequestState.status === "error"
                  ? "text-red-700 dark:text-red-300"
                  : "text-emerald-700 dark:text-emerald-300"
              }`}
              role={resetRequestState.status === "error" ? "alert" : "status"}
            >
              {resetRequestState.message}
            </p>
          ) : null}
        </section>
      ) : null}
      {externalUsageLink ? (
        <Button
          size="xs"
          variant="link"
          className="mt-3 h-auto justify-start px-0 text-[11.5px] text-gold-700 hover:text-gold-800 dark:text-gold-300 dark:hover:text-gold-200"
          render={
            <a
              href={externalUsageLink.href}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`${externalUsageLink.label} (opens in a new tab)`}
            />
          }
        >
          {externalUsageLink.label}
          <ExternalLinkIcon className="size-3" aria-hidden />
        </Button>
      ) : null}
    </div>
  );
}
