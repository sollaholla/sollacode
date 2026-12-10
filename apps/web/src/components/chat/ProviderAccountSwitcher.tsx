import type {
  EnvironmentId,
  ProviderAccountSwitchState,
  ProviderInstanceId,
  ServerProvider,
} from "@t3tools/contracts";
import {
  CheckIcon,
  LoaderCircleIcon,
  LogInIcon,
  PlusIcon,
  Settings2Icon,
  UserRoundIcon,
  XIcon,
} from "lucide-react";
import { memo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";

import { cn } from "~/lib/utils";
import { useProviderUsageStore } from "../../providerUsageStore";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { deriveProviderUsageSummaries, ProviderUsageAccountMeters } from "./ProviderUsageBar";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";

export interface ProviderAccountSwitcherProps {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly activeInstanceId: ProviderInstanceId;
  readonly activeSwitch: ProviderAccountSwitchState | null;
  readonly onSwitchUser: (instanceId: ProviderInstanceId) => void;
  /** Where the usage readings shown beside each account were recorded. */
  readonly environmentId?: EnvironmentId;
  /** The composer's model, kept when the other account offers it. */
  readonly activeModel?: string;
  readonly onUseAccount?: (instanceId: ProviderInstanceId, model: string) => void;
  /** Starts login directly: an account with no login has nothing to sign out of. */
  readonly onSignInAccount?: (instanceId: ProviderInstanceId) => void;
  readonly onAddAccount?: () => void;
  /** Removes a secondary Claude login from the environment. */
  readonly onRemoveAccount?: (instanceId: ProviderInstanceId) => void;
  readonly onManageAccounts?: (() => void) | undefined;
  /** Brings back the sign-in panel of a login still signing in. */
  readonly onShowAccountSwitch?: () => void;
}

function providerAccountIdentity(provider: ServerProvider): {
  readonly sensitive: string | null;
  readonly fallback: string;
} {
  return {
    sensitive: provider.auth.email?.trim() || provider.auth.label?.trim() || null,
    fallback:
      provider.auth.type?.trim() ||
      (provider.auth.status === "unauthenticated" ? "Not signed in" : "Account unavailable"),
  };
}

function accountModel(provider: ServerProvider, activeModel: string | undefined) {
  return (
    provider.models.find((model) => model.slug === activeModel)?.slug ??
    provider.models.find((model) => model.isDefault === true)?.slug ??
    provider.models[0]?.slug
  );
}

const activeSwitchStatuses = new Set<ProviderAccountSwitchState["status"]>([
  "logging_out",
  "starting_login",
  "waiting_for_authentication",
  "waiting_for_code",
  "refreshing_account",
]);

const accountName = (provider: ServerProvider) =>
  provider.displayName?.trim() || String(provider.instanceId);

/** The main login first, then the others by name ("Claude 2" before "Claude 10"). */
export function orderClaudeAccounts(
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<ServerProvider> {
  return providers
    .filter((provider) => provider.enabled && provider.driver === "claudeAgent")
    .toSorted(
      (left, right) =>
        Number(right.instanceId === "claudeAgent") - Number(left.instanceId === "claudeAgent") ||
        accountName(left).localeCompare(accountName(right), undefined, { numeric: true }),
    );
}

/** The plan Claude reports ("Claude Max"), never the email. */
function accountPlan(provider: ServerProvider): string | null {
  const label = provider.auth.label?.trim();
  if (!label || label === provider.auth.email?.trim()) return null;
  return label;
}

function ClaudeAccountRow(props: {
  readonly provider: ServerProvider;
  readonly summary: Parameters<typeof ProviderUsageAccountMeters>[0]["summary"] | undefined;
  readonly active: boolean;
  readonly signingIn: boolean;
  readonly duplicateOf: string | null;
  readonly tabIndex: 0 | -1;
  readonly radioRef: (node: HTMLButtonElement | null) => void;
  readonly onRadioFocus: () => void;
  readonly onRadioKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
  readonly onSelect: () => void;
  readonly onShowSignIn: (() => void) | undefined;
  readonly onSignIn: () => void;
  readonly onRemove: (() => void) | undefined;
}) {
  const { provider } = props;
  const signedIn = provider.auth.status === "authenticated";
  const signedOut = provider.auth.status === "unauthenticated";
  const plan = accountPlan(provider);
  const shortPlan = plan
    ? plan.replace(/^Claude\s+/iu, "").replace(/\s+subscription$/iu, "")
    : null;
  const selectable = signedIn && !props.active && !props.signingIn;
  const reopensSignIn = props.signingIn && props.onShowSignIn !== undefined;
  const activate = reopensSignIn ? props.onShowSignIn : selectable ? props.onSelect : undefined;
  const statusLabel = props.active
    ? "In use"
    : props.signingIn
      ? reopensSignIn
        ? "Finish signing in"
        : "Signing in"
      : signedOut
        ? "Not signed in"
        : signedIn
          ? "Signed in"
          : "Checking sign-in";
  const radioAriaLabel = [accountName(provider), shortPlan, statusLabel].filter(Boolean).join(", ");

  return (
    <div
      className={cn(
        "group relative flex flex-col gap-2 rounded-xl border px-3 py-2.5 transition-colors",
        props.active ? "border-gold-500/40 bg-gold-500/[0.07]" : "border-border/60 bg-muted/20",
        activate !== undefined && "hover:border-border hover:bg-muted/50",
        "has-[[role=radio]:focus-visible]:ring-2 has-[[role=radio]:focus-visible]:ring-ring",
      )}
    >
      {/* Keep the radio control a DOM sibling of secondary actions (reveal,
          Sign in, Remove) so interactive buttons are never nested inside
          role="radio". */}
      <button
        ref={props.radioRef}
        type="button"
        role="radio"
        aria-checked={props.active}
        aria-disabled={activate === undefined && !props.active}
        aria-label={radioAriaLabel}
        tabIndex={props.tabIndex}
        data-claude-account={provider.instanceId}
        onFocus={props.onRadioFocus}
        onClick={activate}
        onKeyDown={props.onRadioKeyDown}
        className={cn(
          "absolute inset-0 z-0 rounded-[inherit] bg-transparent outline-none",
          activate !== undefined ? "cursor-pointer" : "cursor-default",
        )}
      />
      {/* An open reveal confirmation makes the row tall; keep the icon by the name. */}
      <div className="pointer-events-none relative z-10 flex min-w-0 items-center gap-2.5 has-[[role=group]]:items-start">
        <ProviderInstanceIcon
          driverKind={provider.driver}
          displayName={accountName(provider)}
          accentColor={provider.accentColor}
          className="size-6 shrink-0"
          iconClassName="size-5"
        />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-sm font-medium text-foreground">
              {accountName(provider)}
            </span>
            {shortPlan ? (
              <span className="shrink-0 rounded-full border border-border/70 px-1.5 py-px text-[10px] leading-tight text-muted-foreground">
                {shortPlan}
              </span>
            ) : null}
          </span>
          {signedIn && provider.auth.email?.trim() && !props.signingIn ? (
            // Blurred like every account shown in the app; revealing it sits
            // above the sibling radio hit area without triggering selection.
            <span className="pointer-events-auto relative z-10 flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5 gap-y-2 self-start">
              <RedactedSensitiveText
                value={provider.auth.email}
                ariaLabel={`Toggle ${accountName(provider)} account visibility`}
                revealTooltip="Click to reveal account"
                hideTooltip="Click to hide account"
                confirmationMode="inline"
                confirmationMessage="Show the email? Make sure nobody else can see your screen."
                className="max-w-full truncate font-sans text-[11px] leading-normal"
              />
              {props.duplicateOf ? (
                <span className="shrink-0 text-[11px] text-amber-700 dark:text-amber-400">
                  same as {props.duplicateOf}
                </span>
              ) : null}
            </span>
          ) : (
            <span className="truncate text-[11px] text-muted-foreground">
              {props.signingIn
                ? reopensSignIn
                  ? "Finish signing in"
                  : "Signing in…"
                : signedOut
                  ? "Not signed in"
                  : signedIn
                    ? "Signed in"
                    : "Checking sign-in…"}
            </span>
          )}
        </div>
        {props.active ? (
          <CheckIcon className="size-4 shrink-0 text-gold-600 dark:text-gold-400" aria-hidden />
        ) : props.signingIn ? (
          <LoaderCircleIcon
            className="size-4 shrink-0 animate-spin text-muted-foreground"
            aria-hidden
          />
        ) : signedOut || props.onRemove ? (
          <span className="pointer-events-auto relative z-10 flex shrink-0 items-center gap-1 max-md:gap-1.5">
            {signedOut ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="relative h-6 max-md:min-h-8 border-gold-500/40 px-2 text-[11px] text-foreground hover:bg-gold-500/10 pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-10 pointer-coarse:after:min-w-10"
                onClick={props.onSignIn}
              >
                Sign in
              </Button>
            ) : null}
            {props.onRemove ? (
              <button
                type="button"
                className="relative flex size-6 max-md:size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-10 pointer-coarse:after:min-w-10"
                aria-label={`Remove ${accountName(provider)}`}
                title="Remove"
                onClick={() => props.onRemove?.()}
              >
                <XIcon className="size-3.5" aria-hidden />
              </button>
            ) : null}
          </span>
        ) : null}
      </div>
      {signedIn && props.summary ? (
        <div className="pointer-events-none relative z-10">
          <ProviderUsageAccountMeters summary={props.summary} />
        </div>
      ) : null}
    </div>
  );
}

export type ClaudeAccountsPanelProps = Omit<ProviderAccountSwitcherProps, "activeInstanceId"> & {
  /** The account in use here, or null when this place is not on a Claude account yet. */
  readonly activeInstanceId: ProviderInstanceId | null;
  /**
   * Account to offer re-authentication for when `activeInstanceId` is not a
   * Claude instance (e.g. opening the Claude usage chip while Codex is active).
   */
  readonly reauthInstanceId?: ProviderInstanceId;
  readonly close: () => void;
};

/**
 * Every Claude login with its usage, the one in use checked. Shared by the
 * composer's account button, the paused-chat card and the usage card, so all
 * three switch accounts the same way.
 */
export function ClaudeAccountsPanel(props: ClaudeAccountsPanelProps) {
  const persistedByAccountKey = useProviderUsageStore((state) => state.byAccountKey);
  const accounts = orderClaudeAccounts(props.providers);
  const summaries = deriveProviderUsageSummaries(
    accounts,
    [],
    persistedByAccountKey,
    Date.now(),
    props.environmentId,
  );
  const signingInId =
    props.activeSwitch && activeSwitchStatuses.has(props.activeSwitch.status)
      ? props.activeSwitch.instanceId
      : null;
  const duplicateOf = (provider: ServerProvider): string | null => {
    const email = provider.auth.email?.trim().toLowerCase();
    if (!email || provider.auth.status !== "authenticated") return null;
    const earlier = accounts
      .slice(0, accounts.indexOf(provider))
      .find(
        (other) =>
          other.auth.status === "authenticated" && other.auth.email?.trim().toLowerCase() === email,
      );
    return earlier ? accountName(earlier) : null;
  };
  const active = accounts.find((provider) => provider.instanceId === props.activeInstanceId);
  const reauthTarget =
    active ??
    (props.reauthInstanceId !== undefined
      ? accounts.find((provider) => provider.instanceId === props.reauthInstanceId)
      : undefined);
  const [removalId, setRemovalId] = useState<ProviderInstanceId | null>(null);
  const accountToRemove = accounts.find(
    (provider) =>
      provider.instanceId === removalId && provider.instanceId !== props.activeInstanceId,
  );
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeAccountIndex = accounts.findIndex(
    (provider) => provider.instanceId === props.activeInstanceId,
  );
  const [focusedRadioIndex, setFocusedRadioIndex] = useState<number | null>(null);
  const resolvedTabStopIndex =
    focusedRadioIndex !== null && focusedRadioIndex >= 0 && focusedRadioIndex < accounts.length
      ? focusedRadioIndex
      : activeAccountIndex >= 0
        ? activeAccountIndex
        : 0;
  const moveRadioFocus = (nextIndex: number) => {
    if (accounts.length === 0) return;
    const bounded = ((nextIndex % accounts.length) + accounts.length) % accounts.length;
    setFocusedRadioIndex(bounded);
    radioRefs.current[bounded]?.focus();
  };
  return (
    <div className="flex flex-col gap-3" data-claude-accounts-panel>
      <div className="flex items-center justify-between gap-2 px-0.5">
        <p className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
          Claude accounts
        </p>
        {props.onManageAccounts ? (
          <button
            type="button"
            className="relative flex min-h-6 max-md:min-h-8 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-10 pointer-coarse:after:min-w-10"
            onClick={() => {
              props.close();
              props.onManageAccounts?.();
            }}
          >
            <Settings2Icon className="size-3" aria-hidden />
            Manage
          </button>
        ) : null}
      </div>
      <div className="flex flex-col gap-1.5" role="radiogroup" aria-label="Claude accounts">
        {accounts.map((provider, index) => (
          <ClaudeAccountRow
            key={provider.instanceId}
            provider={provider}
            summary={summaries.find((summary) => summary.provider === provider)}
            active={provider.instanceId === props.activeInstanceId}
            signingIn={signingInId === provider.instanceId}
            duplicateOf={duplicateOf(provider)}
            tabIndex={index === resolvedTabStopIndex ? 0 : -1}
            radioRef={(node) => {
              radioRefs.current[index] = node;
            }}
            onRadioFocus={() => setFocusedRadioIndex(index)}
            onRadioKeyDown={(event) => {
              if (event.key === "ArrowDown" || event.key === "ArrowRight") {
                event.preventDefault();
                moveRadioFocus(index + 1);
              } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
                event.preventDefault();
                moveRadioFocus(index - 1);
              } else if (event.key === "Home") {
                event.preventDefault();
                moveRadioFocus(0);
              } else if (event.key === "End") {
                event.preventDefault();
                moveRadioFocus(accounts.length - 1);
              }
            }}
            onShowSignIn={
              props.onShowAccountSwitch
                ? () => {
                    props.close();
                    props.onShowAccountSwitch?.();
                  }
                : undefined
            }
            onSelect={() => {
              const model = accountModel(provider, props.activeModel);
              props.close();
              if (model !== undefined) props.onUseAccount?.(provider.instanceId, model);
            }}
            onSignIn={() => {
              props.close();
              props.onSignInAccount?.(provider.instanceId);
            }}
            onRemove={
              provider.instanceId !== "claudeAgent" && props.onRemoveAccount
                ? () => {
                    if (provider.auth.status === "unauthenticated") {
                      props.onRemoveAccount?.(provider.instanceId);
                    } else {
                      setRemovalId(provider.instanceId);
                    }
                  }
                : undefined
            }
          />
        ))}
      </div>
      <div className="flex flex-col gap-1.5">
        {props.onAddAccount ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="w-full justify-center"
            disabled={signingInId !== null}
            onClick={() => {
              props.close();
              props.onAddAccount?.();
            }}
          >
            <PlusIcon className="size-4" aria-hidden="true" />
            Add account
          </Button>
        ) : null}
        {reauthTarget && reauthTarget.auth.status !== "unauthenticated" ? (
          <button
            type="button"
            className="relative self-center min-h-6 max-md:min-h-8 rounded-md px-2 py-1 text-[11px] text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-10 pointer-coarse:after:min-w-10"
            disabled={signingInId !== null}
            onClick={() => {
              props.close();
              props.onSwitchUser(reauthTarget.instanceId);
            }}
          >
            Sign in to {accountName(reauthTarget)} with a different login
          </button>
        ) : null}
      </div>
      {accountToRemove ? (
        <AlertDialog open onOpenChange={(open) => !open && setRemovalId(null)}>
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>Remove {accountName(accountToRemove)}?</AlertDialogTitle>
              <AlertDialogDescription>
                This removes the account from this environment’s provider list. Chats and Vibe roles
                that use this account will need another one.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
              <Button
                variant="destructive"
                onClick={() => {
                  props.onRemoveAccount?.(accountToRemove.instanceId);
                  setRemovalId(null);
                }}
              >
                Remove account
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      ) : null}
    </div>
  );
}

export const ProviderAccountSwitcher = memo(function ProviderAccountSwitcher(
  props: ProviderAccountSwitcherProps,
) {
  const [open, setOpen] = useState(false);
  const activeProvider = props.providers.find(
    (provider) => provider.instanceId === props.activeInstanceId,
  );
  if (!activeProvider) return null;

  const accountIdentity = providerAccountIdentity(activeProvider);
  const triggerLabel = "Provider account and switch-user controls";
  const isSwitching =
    props.activeSwitch?.instanceId === props.activeInstanceId &&
    activeSwitchStatuses.has(props.activeSwitch.status);
  const isClaude = activeProvider.driver === "claudeAgent";

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-chat-provider-account-switcher="true"
            className={cn(
              "relative flex h-8 min-w-8 items-center justify-center gap-1.5 rounded-full border border-zinc-500 bg-background/80 px-2 text-muted-foreground shadow-xs transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-10 pointer-coarse:after:min-w-9 hover:bg-muted/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
              open && "bg-muted/70 text-foreground",
            )}
            aria-label={triggerLabel}
            title={triggerLabel}
          />
        }
      >
        <ProviderInstanceIcon
          driverKind={activeProvider.driver}
          displayName={accountName(activeProvider)}
          accentColor={activeProvider.accentColor}
          className="size-4"
          iconClassName="size-4"
          indicatorBackground="var(--background)"
        />
        {isSwitching ? (
          <LoaderCircleIcon className="size-3 animate-spin" aria-hidden="true" />
        ) : (
          <UserRoundIcon className="size-3" aria-hidden="true" />
        )}
      </PopoverTrigger>

      <PopoverPopup
        align="end"
        side="top"
        className={cn(
          "w-[min(21rem,calc(100vw-1rem))]",
          isClaude &&
            "border border-gold-500/30 shadow-[0_24px_64px_-24px_rgba(0,0,0,0.75),0_0_0_1px_color-mix(in_srgb,var(--gold-500)_6%,transparent)]",
        )}
        viewportClassName="p-3"
        aria-label="Provider account"
      >
        {isClaude ? (
          <ClaudeAccountsPanel {...props} close={() => setOpen(false)} />
        ) : (
          <div className="flex flex-col gap-3" data-provider-account-layout>
            <div className="flex items-center gap-3 rounded-lg bg-muted/45 px-3 py-3">
              <ProviderInstanceIcon
                driverKind={activeProvider.driver}
                displayName={accountName(activeProvider)}
                accentColor={activeProvider.accentColor}
                className="size-8"
                iconClassName="size-7"
              />
              <div className="flex min-w-0 flex-col items-start">
                {accountIdentity.sensitive ? (
                  <RedactedSensitiveText
                    value={accountIdentity.sensitive}
                    ariaLabel="Toggle provider account visibility"
                    revealTooltip="Click to reveal account"
                    hideTooltip="Click to hide account"
                    confirmationMode="inline"
                    confirmationMessage="Reveal the signed-in account? Make sure nobody else can see your screen."
                    className="max-w-full truncate font-sans text-sm font-medium leading-normal text-foreground"
                  />
                ) : (
                  <p className="truncate text-sm font-medium">{accountIdentity.fallback}</p>
                )}
                <p className="truncate text-xs text-muted-foreground">
                  {activeProvider.displayName ?? String(activeProvider.driver)}
                </p>
              </div>
            </div>

            <Button
              type="button"
              size="sm"
              variant="outline"
              className="w-full justify-start"
              disabled={isSwitching}
              onClick={() => {
                props.onSwitchUser(activeProvider.instanceId);
                setOpen(false);
              }}
            >
              <LogInIcon className="size-4" aria-hidden="true" />
              {isSwitching
                ? "Switching user…"
                : activeProvider.driver === "deepcode"
                  ? "Switch account"
                  : "Switch user"}
            </Button>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {activeProvider.driver === "deepcode"
                ? "Choose a saved API key for new work. Running work keeps its current account."
                : "Solla Code signs out of this provider, starts its secure login flow, and keeps the current conversation running."}
            </p>
          </div>
        )}
      </PopoverPopup>
    </Popover>
  );
});
