import {
  type EnvironmentId,
  type ProviderAccountSwitchState,
  type ServerProvider,
  type ServerProviderPastAccount,
} from "@t3tools/contracts";
import { LogInIcon, XIcon } from "lucide-react";
import { type ReactNode, useId, useLayoutEffect, useMemo, useRef, useState } from "react";

import { SECTION_LABEL_CLASS } from "~/lib/typeScale";
import { cn } from "~/lib/utils";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { useProviderUsageStore } from "../../providerUsageStore";
import { RedactedInlineText, RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  ACCOUNT_REMOVE_BUTTON_CLASS,
  AccountPlanChip,
  AccountRemovalConfirm,
} from "./AccountRowParts";
import {
  providerAccountPlan,
  providerCanSwitchAccount,
  providerNeedsAccountRepair,
  type RequestProviderAccountAction,
} from "./providerAccountActions";
import { isProviderAccountSwitchActive } from "./providerAccountSwitchState";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import {
  accountMeterWindows,
  deriveProviderUsageSummaries,
  ProviderUsageAccountMeters,
} from "./ProviderUsageBar";
import { isSessionScopedUsageDriver, providerUsageName } from "./providerUsage/providerUsageModel";
import { useMinuteTick } from "./providerUsage/UsageWindowMeters";

const planName = (plan: string): string => plan.replace(/\s+subscription$/iu, "");

/** History can be a year old, so the year shows once it isn't this one. */
function formatAccountDate(date: string): string {
  const value = new Date(date);
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    ...(value.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }),
  }).format(value);
}

/**
 * The button that signs this provider in, repairs its login or replaces it,
 * whichever its state calls for, with a line on what happens next.
 */
export function ProviderAccountActionButton(props: {
  readonly provider: ServerProvider;
  readonly activeSwitch: ProviderAccountSwitchState | null;
  readonly onSwitchUser: RequestProviderAccountAction;
  /** Brings back the sign-in panel of a login still signing in. */
  readonly onShowAccountSwitch?: (() => void) | undefined;
  readonly close: () => void;
}) {
  const { provider } = props;
  if (!providerCanSwitchAccount(provider)) {
    return (
      <p className="text-xs leading-relaxed text-muted-foreground">
        In-app account switching is not supported for this provider.
      </p>
    );
  }
  const isSwitching =
    props.activeSwitch?.instanceId === provider.instanceId &&
    isProviderAccountSwitchActive(props.activeSwitch);
  const needsRepair = providerNeedsAccountRepair(provider);
  const signedOut = provider.auth.status === "unauthenticated";
  const isDeepCode = provider.driver === "deepcode";
  const canResumeFlow = isSwitching && props.onShowAccountSwitch !== undefined;
  const actionIntent = needsRepair ? "reauthenticate" : signedOut ? "sign-in" : "choose";
  const actionLabel = canResumeFlow
    ? "Finish signing in"
    : isSwitching
      ? needsRepair
        ? "Repairing sign-in…"
        : signedOut
          ? "Signing in…"
          : "Switching user…"
      : isDeepCode
        ? "Switch account"
        : needsRepair
          ? "Repair sign-in"
          : signedOut
            ? "Sign in"
            : "Switch user";
  const helperCopy = canResumeFlow
    ? "Sign-in is in progress on the host. Reopen the panel to finish."
    : isDeepCode
      ? "Choose a saved API key for new work. Running work keeps its current account."
      : needsRepair
        ? "Confirm replacing the saved credential before signing in again."
        : signedOut
          ? "Start sign-in for this provider on the current host."
          : "Review the provider instance and host before replacing this login.";
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="w-full justify-start"
        disabled={isSwitching && !canResumeFlow}
        onClick={() => {
          props.close();
          if (canResumeFlow) props.onShowAccountSwitch?.();
          else props.onSwitchUser(provider.instanceId, actionIntent);
        }}
      >
        <LogInIcon className="size-4" aria-hidden="true" />
        {actionLabel}
      </Button>
      <p className="text-xs leading-relaxed text-muted-foreground">{helperCopy}</p>
    </>
  );
}

function CurrentAccountRow(props: {
  readonly provider: ServerProvider;
  readonly environmentId: EnvironmentId | undefined;
  readonly signingIn: boolean;
}) {
  const { provider, environmentId } = props;
  const persistedByAccountKey = useProviderUsageStore((state) => state.byAccountKey);
  const [summary] = useMemo(
    () =>
      deriveProviderUsageSummaries(
        [provider],
        [],
        persistedByAccountKey,
        Date.now(),
        environmentId,
      ),
    [environmentId, persistedByAccountKey, provider],
  );
  // Credits and other balances have no share used, so the meters leave them out.
  const balances =
    summary?.windows.filter((window) => window.usedPercent === null && window.detail) ?? [];
  const signedIn = provider.auth.status === "authenticated";
  const email = signedIn ? provider.auth.email?.trim() : undefined;
  const plan = providerAccountPlan(provider);
  const status = props.signingIn
    ? "Signing in…"
    : providerNeedsAccountRepair(provider)
      ? "Sign-in needs repair"
      : signedIn
        ? "In use"
        : provider.auth.status === "unauthenticated"
          ? "Signed out"
          : "Account not reported";
  return (
    <li
      className="flex min-w-0 flex-col gap-2 rounded-xl border border-gold-500/40 bg-gold-500/[0.07] px-3 py-2.5"
      aria-current={signedIn ? "true" : undefined}
      data-provider-current-account
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <ProviderInstanceIcon
          driverKind={provider.driver}
          displayName={providerUsageName(provider)}
          accentColor={provider.accentColor}
          className="size-6 shrink-0"
          iconClassName="size-5"
        />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
            {email ? (
              <RedactedSensitiveText
                value={email}
                ariaLabel="Toggle provider account visibility"
                revealTooltip="Click to reveal account"
                hideTooltip="Click to hide account"
                confirmationMode="inline"
                confirmationMessage="Reveal the signed-in account? Make sure nobody else can see your screen."
                className="truncate font-sans text-sm font-medium leading-normal text-foreground"
              />
            ) : (
              <span className="min-w-0 wrap-anywhere text-sm font-medium">
                <RedactedInlineText text={plan ?? providerUsageName(provider)} />
              </span>
            )}
            {email && plan ? <AccountPlanChip plan={planName(plan)} /> : null}
          </div>
          <span className="text-caption text-muted-foreground">{status}</span>
        </div>
      </div>
      {signedIn && summary && !isSessionScopedUsageDriver(provider.driver) ? (
        <>
          {balances.length === 0 || accountMeterWindows(summary).length > 0 ? (
            <ProviderUsageAccountMeters summary={summary} />
          ) : null}
          {balances.map((window) => (
            <span
              key={window.key}
              className="flex items-baseline justify-between gap-2 text-caption leading-tight"
            >
              <span className="min-w-0 truncate text-muted-foreground">{window.label}</span>
              <span className="font-medium tabular-nums">{window.detail}</span>
            </span>
          ))}
        </>
      ) : null}
    </li>
  );
}

/**
 * A past account's limits as they were last read. Drawn without the warning
 * colours and pace marks of live usage: none of it is happening now.
 */
function PastAccountUsage(props: { readonly account: ServerProviderPastAccount }) {
  const nowMs = useMinuteTick();
  const { windows } = props.account;
  if (windows.length === 0) {
    return <span className="text-caption text-muted-foreground/80">No usage saved</span>;
  }
  return (
    <ul
      className="grid w-full grid-cols-[repeat(auto-fit,minmax(5.5rem,1fr))] gap-x-3 gap-y-1.5"
      aria-label="Usage when last read"
    >
      {windows.map((window) => {
        const hasReset = window.resetAt !== null && window.resetAt <= nowMs;
        return (
          <li key={window.key} className="flex min-w-0 flex-col gap-1 text-caption leading-tight">
            {hasReset ? (
              <>
                <span className="truncate text-muted-foreground">{window.label}</span>
                <span className="text-muted-foreground/80">Reset since last reading</span>
              </>
            ) : (
              <>
                <span className="flex flex-wrap items-baseline justify-between gap-x-2">
                  <span className="min-w-0 truncate text-muted-foreground">{window.label}</span>
                  <span className="font-medium tabular-nums text-foreground/70">
                    {window.usedPercent === null
                      ? (window.detail ?? "Available")
                      : `${Math.round(window.usedPercent)}% used`}
                  </span>
                </span>
                {window.usedPercent === null ? null : (
                  <span
                    aria-hidden="true"
                    className="block h-1 overflow-hidden rounded-full bg-foreground/8"
                  >
                    <span
                      className="block h-full rounded-full bg-foreground/35"
                      style={{ width: `${window.usedPercent}%` }}
                    />
                  </span>
                )}
              </>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function PastAccountRow(props: {
  readonly provider: ServerProvider;
  readonly account: ServerProviderPastAccount;
  /** Resolves to whether the account was removed. */
  readonly onForget: (() => Promise<boolean>) | undefined;
}) {
  const { account, provider } = props;
  const id = useId();
  const explanationId = `${id}-explanation`;
  const confirmId = `${id}-confirm`;
  const [explaining, setExplaining] = useState(false);
  const [removal, setRemoval] = useState<"idle" | "confirming" | "removing" | "failed">("idle");
  const removeButtonRef = useRef<HTMLButtonElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const explanationRef = useRef<HTMLParagraphElement>(null);
  const confirming = removal === "confirming" || removal === "removing";
  const wasConfirming = useRef(false);
  useLayoutEffect(() => {
    if (confirming && !wasConfirming.current) cancelButtonRef.current?.focus();
    else if (!confirming && wasConfirming.current) removeButtonRef.current?.focus();
    wasConfirming.current = confirming;
  }, [confirming]);
  useLayoutEffect(() => {
    // On the last row of a popup that scrolls, it would open below the fold.
    if (explaining) explanationRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [explaining]);

  // The email stays out of every label; the date tells the rows apart.
  const lastSignedIn = formatAccountDate(account.lastSignedInAt);
  const explanation =
    account.usageReportedAt === null
      ? `This is a past account, last signed in on ${lastSignedIn}. To use it again, sign in to it.`
      : `This is a past account. Its usage is from when it was last signed in, read on ${formatAccountDate(account.usageReportedAt)}. To use it again, sign in to it.`;

  return (
    <li
      className="flex min-w-0 flex-col gap-2 rounded-xl border border-border/60 bg-muted/20 px-3 py-2.5"
      data-provider-past-account={account.id}
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <ProviderInstanceIcon
          driverKind={provider.driver}
          displayName={providerUsageName(provider)}
          className="size-6 shrink-0 opacity-50"
          iconClassName="size-5"
        />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <RedactedSensitiveText
              value={account.email}
              ariaLabel={`Toggle visibility of the account last signed in ${lastSignedIn}`}
              revealTooltip="Click to reveal account"
              hideTooltip="Click to hide account"
              confirmationMode="inline"
              confirmationMessage="Show the email? Make sure nobody else can see your screen."
              className="truncate font-sans text-sm font-medium leading-normal"
            />
            {account.plan && account.plan.toLowerCase() !== account.email.toLowerCase() ? (
              <AccountPlanChip plan={planName(account.plan)} />
            ) : null}
          </div>
          <span className="text-caption text-muted-foreground">Last signed in {lastSignedIn}</span>
        </div>
        {props.onForget ? (
          <button
            ref={removeButtonRef}
            type="button"
            className={ACCOUNT_REMOVE_BUTTON_CLASS}
            disabled={removal === "removing"}
            aria-label={`Remove the account last signed in ${lastSignedIn}`}
            aria-expanded={confirming}
            aria-controls={confirming ? confirmId : undefined}
            title="Remove"
            onClick={() => setRemoval(confirming ? "idle" : "confirming")}
          >
            <XIcon className="size-3.5" aria-hidden />
          </button>
        ) : null}
      </div>
      <PastAccountUsage account={account} />
      <div>
        {/* aria-disabled, not disabled: a disabled button can't be tapped or
            focused, so it could never say why it doesn't work. */}
        <Tooltip disabled={explaining}>
          <TooltipTrigger
            render={
              <Button
                size="xs"
                variant="outline"
                aria-disabled="true"
                aria-label={`Use account last signed in ${lastSignedIn}`}
                aria-describedby={explanationId}
                aria-expanded={explaining}
                aria-controls={explanationId}
                className="w-full cursor-help justify-center border-dashed bg-transparent text-muted-foreground/75 shadow-none before:shadow-none! dark:bg-transparent [:hover,[data-pressed]]:bg-transparent dark:[:hover,[data-pressed]]:bg-transparent"
                onClick={() => setExplaining((current) => !current)}
              >
                Use account
              </Button>
            }
          />
          <TooltipPopup side="top" className="max-w-64">
            {explanation}
          </TooltipPopup>
        </Tooltip>
        <p
          ref={explanationRef}
          id={explanationId}
          hidden={!explaining}
          className="mt-2 text-xs leading-relaxed text-muted-foreground"
        >
          {explanation}
        </p>
      </div>
      {confirming ? (
        <AccountRemovalConfirm
          id={confirmId}
          ariaLabel="Confirm removing this past account"
          confirmLabel="Remove"
          removing={removal === "removing"}
          cancelButtonRef={cancelButtonRef}
          onCancel={() => setRemoval("idle")}
          onConfirm={() => {
            setRemoval("removing");
            // Once removed, the host's next update takes this row away.
            void props.onForget?.().then((removed) => {
              if (!removed) setRemoval("failed");
            });
          }}
        >
          Remove this account from the list? This only forgets its saved history. It doesn’t sign
          anyone out.
        </AccountRemovalConfirm>
      ) : null}
      {removal === "failed" ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          This account couldn’t be removed. Try again.
        </p>
      ) : null}
    </li>
  );
}

/**
 * The account signed in to a provider that holds one login at a time, then the
 * accounts used on this host before it. Those are history: they can be looked
 * at and removed, not selected.
 */
export function ProviderAccountHistoryList(props: {
  readonly provider: ServerProvider;
  readonly environmentId?: EnvironmentId | undefined;
  readonly signingIn?: boolean;
  /** What can be done with the current account, shown right below it. */
  readonly children?: ReactNode;
}) {
  const { provider, environmentId } = props;
  const forgetPastAccount = useAtomCommand(serverEnvironment.forgetProviderPastAccount, {
    reportFailure: false,
  });
  // Absent from hosts that predate this, which can't remove an account either.
  const pastAccounts = provider.pastAccounts ?? [];
  const listRef = useRef<HTMLDivElement>(null);
  const removedIdRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const removedId = removedIdRef.current;
    if (removedId === null || pastAccounts.some((account) => account.id === removedId)) return;
    removedIdRef.current = null;
    // Its row held the focus; without this the next Tab would start over.
    if (document.activeElement === null || document.activeElement === document.body) {
      listRef.current?.focus();
    }
  }, [pastAccounts]);
  const label = `${providerUsageName(provider)} accounts`;
  return (
    <div
      ref={listRef}
      role="group"
      aria-label={label}
      tabIndex={-1}
      className="flex w-full min-w-0 flex-col gap-3 outline-none"
      data-provider-account-history={provider.instanceId}
    >
      <p className={cn(SECTION_LABEL_CLASS, "wrap-anywhere px-0.5 text-muted-foreground")}>
        {label}
      </p>
      <ul className="flex min-w-0 flex-col" aria-label="Current account">
        <CurrentAccountRow
          provider={provider}
          environmentId={environmentId}
          signingIn={props.signingIn === true}
        />
      </ul>
      {props.children}
      {pastAccounts.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-1.5">
          <p className="px-0.5 text-caption font-medium text-muted-foreground">Past accounts</p>
          <ul className="flex min-w-0 flex-col gap-1.5" aria-label="Past accounts">
            {pastAccounts.map((account) => (
              <PastAccountRow
                key={account.id}
                provider={provider}
                account={account}
                onForget={
                  environmentId === undefined
                    ? undefined
                    : async () => {
                        removedIdRef.current = account.id;
                        const result = await forgetPastAccount({
                          environmentId,
                          input: { instanceId: provider.instanceId, accountId: account.id },
                        });
                        if (result._tag === "Success") return true;
                        removedIdRef.current = null;
                        return false;
                      }
                }
              />
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

/** The account list as a popup shows it, with the current account's sign-in actions. */
export function ProviderAccountHistoryPanel(
  props: Parameters<typeof ProviderAccountActionButton>[0] & {
    readonly environmentId?: EnvironmentId | undefined;
  },
) {
  return (
    <ProviderAccountHistoryList
      provider={props.provider}
      environmentId={props.environmentId}
      signingIn={
        props.activeSwitch?.instanceId === props.provider.instanceId &&
        isProviderAccountSwitchActive(props.activeSwitch)
      }
    >
      <div className="flex flex-col gap-2">
        <ProviderAccountActionButton {...props} />
      </div>
    </ProviderAccountHistoryList>
  );
}
