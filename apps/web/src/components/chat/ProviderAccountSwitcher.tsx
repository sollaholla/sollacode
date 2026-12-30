import {
  PROVIDER_DISPLAY_NAMES,
  type EnvironmentId,
  type ProviderAccountSwitchState,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { isSingleLoginDriver } from "@t3tools/shared/providerDriver";
import { LoaderCircleIcon, PlusIcon, Settings2Icon, UserRoundIcon, XIcon } from "lucide-react";
import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { SECTION_LABEL_CLASS } from "~/lib/typeScale";
import { useProviderUsageStore } from "../../providerUsageStore";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { separateAccountFilesText } from "../ClaudeAccountFilesNotification.logic";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { deriveProviderUsageSummaries, ProviderUsageAccountMeters } from "./ProviderUsageBar";
import {
  providerAccountActionSurface,
  providerAccountPlan,
  providerNeedsAccountRepair,
  type RequestProviderAccountAction,
} from "./providerAccountActions";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import {
  ACCOUNT_REMOVE_BUTTON_CLASS,
  AccountPlanChip,
  AccountRemovalConfirm,
} from "./AccountRowParts";
import {
  ProviderAccountActionButton,
  ProviderAccountHistoryPanel,
} from "./ProviderAccountHistoryPanel";

export interface ProviderAccountSwitcherProps {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly activeInstanceId: ProviderInstanceId;
  readonly activeSwitch: ProviderAccountSwitchState | null;
  readonly onSwitchUser: RequestProviderAccountAction;
  /** Where the usage readings shown beside each account were recorded. */
  readonly environmentId?: EnvironmentId;
  /** The composer's model, kept when the other account offers it. */
  readonly activeModel?: string;
  readonly selectionContext?: string;
  readonly triggerLabel?: string;
  readonly onOpenAccountSettings?: (instanceId: ProviderInstanceId) => void;
  readonly onUseAccount?: (instanceId: ProviderInstanceId, model: string) => void;
  /** Starts login directly: an account with no login has nothing to sign out of. */
  readonly onSignInAccount?: (instanceId: ProviderInstanceId) => void;
  readonly onAddAccount?: () => Promise<boolean>;
  /** Whether a new Claude account is currently being created or loaded on the host. */
  readonly addingAccount?: boolean;
  /** Removes a secondary Claude login from the environment. */
  readonly onRemoveAccount?: (instanceId: ProviderInstanceId) => void | Promise<unknown>;
  readonly onManageAccounts?: (() => void) | undefined;
  /** Preferred popover side; defaults to "top" for bottom-composer placement. */
  readonly side?: "top" | "bottom";
  /** Brings back the sign-in panel of a login still signing in. */
  readonly onShowAccountSwitch?: () => void;
}

function providerAccountIdentity(provider: ServerProvider): {
  readonly sensitive: string | null;
  readonly fallback: string;
} {
  const authenticated = provider.auth.status === "authenticated";
  return {
    sensitive: authenticated
      ? provider.auth.email?.trim() || provider.auth.label?.trim() || null
      : null,
    fallback:
      (authenticated ? provider.auth.type?.trim() : null) ||
      (providerNeedsAccountRepair(provider)
        ? "Sign-in needs repair"
        : provider.auth.status === "unauthenticated"
          ? "Not signed in"
          : "Account unavailable"),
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

function ClaudeAccountRow(props: {
  readonly provider: ServerProvider;
  readonly summary: Parameters<typeof ProviderUsageAccountMeters>[0]["summary"] | undefined;
  readonly selected: boolean;
  readonly signingIn: boolean;
  readonly duplicateOf: string | null;
  readonly onUse: (() => void) | undefined;
  readonly onOpenSettings: (() => void) | undefined;
  readonly onShowSignIn: (() => void) | undefined;
  readonly onSignIn: (() => void) | undefined;
  readonly onRemove: (() => void) | undefined;
  readonly removing: boolean;
  readonly confirmingRemoval: boolean;
  readonly onConfirmRemove: (() => void) | undefined;
  readonly onCancelRemove: (() => void) | undefined;
}) {
  const { provider } = props;
  const confirmRegionId = useId();
  const rowRef = useRef<HTMLLIElement | null>(null);
  const removeButtonRef = useRef<HTMLButtonElement | null>(null);
  const cancelRemoveButtonRef = useRef<HTMLButtonElement | null>(null);
  const wasConfirmingRef = useRef(false);
  const restoreRemoveFocusRef = useRef(false);
  useLayoutEffect(() => {
    const wasConfirming = wasConfirmingRef.current;
    wasConfirmingRef.current = props.confirmingRemoval;
    if (props.confirmingRemoval && !wasConfirming) {
      restoreRemoveFocusRef.current = false;
      cancelRemoveButtonRef.current?.focus();
    } else if (!props.confirmingRemoval && !props.removing && restoreRemoveFocusRef.current) {
      restoreRemoveFocusRef.current = false;
      if (
        document.activeElement === null ||
        document.activeElement === document.body ||
        rowRef.current?.contains(document.activeElement)
      ) {
        removeButtonRef.current?.focus();
      }
    }
  }, [props.confirmingRemoval, props.removing]);
  const name = accountName(provider);
  const signedIn = provider.auth.status === "authenticated";
  const signedOut = provider.auth.status === "unauthenticated";
  const separateFiles = separateAccountFilesText(provider.separateAccountFiles ?? []);
  const plan = providerAccountPlan(provider)
    ?.replace(/^Claude\s+/iu, "")
    .replace(/\s+subscription$/iu, "");
  const status = props.signingIn
    ? "Signing in…"
    : providerNeedsAccountRepair(provider)
      ? "Sign-in needs repair"
      : signedOut
        ? "Signed out"
        : signedIn
          ? "Signed in"
          : "Checking sign-in…";

  return (
    <li
      ref={rowRef}
      className={cn(
        "flex min-w-0 flex-col gap-2 rounded-xl border px-3 py-2.5",
        props.selected ? "border-gold-500/40 bg-gold-500/[0.07]" : "border-border/60 bg-muted/20",
      )}
      aria-current={props.selected ? "true" : undefined}
      data-claude-account={provider.instanceId}
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <ProviderInstanceIcon
          driverKind={provider.driver}
          displayName={name}
          accentColor={provider.accentColor}
          className="size-6 shrink-0"
          iconClassName="size-5"
        />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="max-w-full truncate text-sm font-medium">{name}</span>
            {plan ? <AccountPlanChip plan={plan} /> : null}
          </div>
          <span className="text-caption text-muted-foreground">
            {status}
            {props.selected ? " · Selected" : ""}
          </span>
          {signedIn && provider.auth.email?.trim() && !props.signingIn ? (
            <div className="w-full max-w-full">
              <RedactedSensitiveText
                value={provider.auth.email}
                ariaLabel={`Toggle ${name} account visibility`}
                revealTooltip="Click to reveal account"
                hideTooltip="Click to hide account"
                confirmationMode="inline"
                confirmationMessage="Show the email? Make sure nobody else can see your screen."
                className="max-w-full truncate font-sans text-caption leading-normal"
              />
            </div>
          ) : null}
          {props.duplicateOf ? (
            <span className="text-caption text-amber-700 dark:text-amber-400">
              Same as {props.duplicateOf}
            </span>
          ) : null}
        </div>
        {!props.selected && !props.signingIn && props.onRemove ? (
          <button
            ref={removeButtonRef}
            type="button"
            disabled={props.removing}
            {...(!signedOut
              ? {
                  "aria-expanded": props.confirmingRemoval,
                  "aria-controls": props.confirmingRemoval ? confirmRegionId : undefined,
                }
              : {})}
            className={ACCOUNT_REMOVE_BUTTON_CLASS}
            aria-label={`Remove ${name}`}
            title="Remove"
            onClick={props.onRemove}
          >
            {props.removing ? (
              <LoaderCircleIcon className="size-3.5 animate-spin" aria-hidden />
            ) : (
              <XIcon className="size-3.5" aria-hidden />
            )}
          </button>
        ) : null}
      </div>
      {separateFiles ? (
        <p className="text-caption text-muted-foreground wrap-anywhere">{separateFiles}</p>
      ) : null}
      {signedIn && props.summary ? <ProviderUsageAccountMeters summary={props.summary} /> : null}
      {props.signingIn && props.onShowSignIn ? (
        <Button
          size="xs"
          variant="outline"
          className="w-full justify-center"
          onClick={props.onShowSignIn}
          aria-label={`Finish signing in to ${name}`}
        >
          Finish signing in
        </Button>
      ) : !props.signingIn &&
        (signedOut || providerNeedsAccountRepair(provider)) &&
        props.onSignIn ? (
        <Button
          size="xs"
          variant="outline"
          className="w-full justify-center"
          onClick={props.onSignIn}
          aria-label={
            providerNeedsAccountRepair(provider)
              ? `Repair sign-in for ${name}`
              : `Sign in to ${name}`
          }
        >
          {providerNeedsAccountRepair(provider) ? "Repair sign-in" : "Sign in"}
        </Button>
      ) : !props.signingIn && signedIn && !props.selected && props.onOpenSettings ? (
        <Button
          size="xs"
          variant="outline"
          className="w-full justify-center"
          onClick={props.onOpenSettings}
          aria-label={`Open account settings for ${name}`}
        >
          Open account settings
        </Button>
      ) : !props.signingIn && signedIn && !props.selected && props.onUse ? (
        <Button
          size="xs"
          variant="outline"
          className="w-full justify-center"
          onClick={props.onUse}
          aria-label={`Use account ${name}`}
        >
          Use account
        </Button>
      ) : null}
      {props.confirmingRemoval ? (
        <AccountRemovalConfirm
          id={confirmRegionId}
          ariaLabel={`Confirm removing ${name}`}
          confirmLabel="Remove account"
          removing={props.removing}
          cancelButtonRef={cancelRemoveButtonRef}
          onCancel={() => {
            restoreRemoveFocusRef.current = true;
            props.onCancelRemove?.();
          }}
          onConfirm={() => {
            restoreRemoveFocusRef.current = true;
            props.onConfirmRemove?.();
          }}
        >
          Remove {name} from this environment’s provider list? Chats and Vibe roles that use it will
          need another account.
        </AccountRemovalConfirm>
      ) : null}
    </li>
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
 * Lists Claude logins and their usage. The selected account and each login’s
 * authentication status are independent.
 */
export function ClaudeAccountsPanel(props: ClaudeAccountsPanelProps) {
  const persistedByAccountKey = useProviderUsageStore((state) => state.byAccountKey);
  const accounts = useMemo(() => orderClaudeAccounts(props.providers), [props.providers]);
  const summaries = useMemo(
    () =>
      deriveProviderUsageSummaries(
        accounts,
        [],
        persistedByAccountKey,
        Date.now(),
        props.environmentId,
      ),
    [accounts, persistedByAccountKey, props.environmentId],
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
    props.reauthInstanceId === undefined
      ? active
      : accounts.find((provider) => provider.instanceId === props.reauthInstanceId);
  const [adding, setAdding] = useState(false);
  const addInFlight = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const addAccount = async () => {
    if (!props.onAddAccount || addInFlight.current) return;
    addInFlight.current = true;
    setAdding(true);
    try {
      const accepted = await props.onAddAccount();
      if (accepted && mounted.current) props.close();
    } finally {
      addInFlight.current = false;
      if (mounted.current) setAdding(false);
    }
  };
  const selectionContext =
    props.selectionContext ??
    (props.onOpenAccountSettings &&
    accounts.some(
      (account) =>
        account.instanceId !== props.activeInstanceId &&
        account.instanceId !== signingInId &&
        account.auth.status === "authenticated",
    )
      ? "Open account settings to view or edit a saved login on this host."
      : undefined);
  const [removalId, setRemovalId] = useState<ProviderInstanceId | null>(null);
  const [removingId, setRemovingId] = useState<ProviderInstanceId | null>(null);
  const removeInFlight = useRef(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const removedInstanceIdRef = useRef<ProviderInstanceId | null>(null);
  useLayoutEffect(() => {
    const removedId = removedInstanceIdRef.current;
    if (!removedId) return;
    if (accounts.some((account) => account.instanceId === removedId)) return;
    removedInstanceIdRef.current = null;
    if (
      document.activeElement === null ||
      document.activeElement === document.body ||
      !panelRef.current?.contains(document.activeElement)
    ) {
      const fallback =
        addButtonRef.current ??
        panelRef.current?.querySelector<HTMLElement>("button:not(:disabled)") ??
        null;
      fallback?.focus();
    }
  }, [accounts]);
  const runRemoveAccount = async (instanceId: ProviderInstanceId) => {
    if (!props.onRemoveAccount || removeInFlight.current) return;
    removeInFlight.current = true;
    removedInstanceIdRef.current = instanceId;
    setRemovingId(instanceId);
    try {
      await props.onRemoveAccount(instanceId);
    } catch {
      removedInstanceIdRef.current = null;
    } finally {
      removeInFlight.current = false;
      if (mounted.current) {
        setRemovingId(null);
        setRemovalId((current) => (current === instanceId ? null : current));
      }
    }
  };
  const isAdding = adding || props.addingAccount === true;
  return (
    <div ref={panelRef} className="flex w-full min-w-0 flex-col gap-3" data-claude-accounts-panel>
      <div className="flex min-w-0 items-center justify-between gap-2 px-0.5">
        <p className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}>Claude accounts</p>
        {props.onManageAccounts ? (
          <button
            type="button"
            className="relative flex min-h-6 max-md:min-h-8 shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-caption text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-10 pointer-coarse:after:min-w-10"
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
      {selectionContext ? (
        <p className="break-words px-0.5 text-xs leading-relaxed text-muted-foreground">
          {selectionContext}
        </p>
      ) : null}
      <ul className="flex min-w-0 flex-col gap-1.5" aria-label="Claude accounts">
        {accounts.map((provider) => {
          const model = accountModel(provider, props.activeModel);
          return (
            <ClaudeAccountRow
              key={provider.instanceId}
              provider={provider}
              summary={summaries.find((summary) => summary.provider === provider)}
              selected={provider.instanceId === props.activeInstanceId}
              signingIn={signingInId === provider.instanceId}
              duplicateOf={duplicateOf(provider)}
              onShowSignIn={
                props.onShowAccountSwitch
                  ? () => {
                      props.close();
                      props.onShowAccountSwitch?.();
                    }
                  : undefined
              }
              onOpenSettings={
                props.onOpenAccountSettings
                  ? () => {
                      props.close();
                      props.onOpenAccountSettings?.(provider.instanceId);
                    }
                  : undefined
              }
              onUse={
                model !== undefined && props.onUseAccount
                  ? () => {
                      props.close();
                      props.onUseAccount?.(provider.instanceId, model);
                    }
                  : undefined
              }
              onSignIn={
                props.onSignInAccount
                  ? () => {
                      props.close();
                      props.onSignInAccount?.(provider.instanceId);
                    }
                  : undefined
              }
              onRemove={
                provider.instanceId !== "claudeAgent" && props.onRemoveAccount
                  ? () => {
                      if (provider.auth.status === "unauthenticated") {
                        void runRemoveAccount(provider.instanceId);
                      } else {
                        setRemovalId((current) =>
                          current === provider.instanceId ? null : provider.instanceId,
                        );
                      }
                    }
                  : undefined
              }
              removing={removingId === provider.instanceId}
              confirmingRemoval={
                removalId === provider.instanceId && provider.instanceId !== props.activeInstanceId
              }
              onConfirmRemove={() => void runRemoveAccount(provider.instanceId)}
              onCancelRemove={() => setRemovalId(null)}
            />
          );
        })}
      </ul>
      <div className="flex min-w-0 flex-col gap-1.5">
        {props.onAddAccount ? (
          <Button
            ref={addButtonRef}
            type="button"
            size="sm"
            variant="outline"
            className="w-full justify-center"
            disabled={isAdding || signingInId !== null}
            onClick={() => void addAccount()}
          >
            <PlusIcon className="size-3.5" aria-hidden="true" />
            {isAdding ? "Adding account…" : "Add account"}
          </Button>
        ) : null}
        {isAdding ? (
          <span role="status" className="text-center text-xs text-muted-foreground">
            Creating a login on this host…
          </span>
        ) : null}
        {reauthTarget &&
        reauthTarget.auth.status !== "unauthenticated" &&
        !providerNeedsAccountRepair(reauthTarget) ? (
          <button
            type="button"
            className="relative max-w-full self-center min-h-6 max-md:min-h-8 rounded-md px-2 py-1 text-center text-caption leading-snug text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-10 pointer-coarse:after:min-w-10"
            disabled={signingInId !== null}
            onClick={() => {
              props.close();
              props.onSwitchUser(reauthTarget.instanceId, "reauthenticate");
            }}
          >
            Sign in to {accountName(reauthTarget)} with a different login
          </button>
        ) : null}
      </div>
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
  const triggerLabel = props.triggerLabel ?? "Provider account and switch-user controls";
  const isSwitching =
    props.activeSwitch?.instanceId === props.activeInstanceId &&
    activeSwitchStatuses.has(props.activeSwitch.status);
  const isClaude = providerAccountActionSurface(activeProvider, "choose") === "claude";
  const hasAccountList = isClaude || isSingleLoginDriver(activeProvider.driver);
  const close = () => setOpen(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-chat-provider-account-switcher="true"
            className={cn(
              "relative flex h-8 min-w-8 items-center justify-center gap-1.5 rounded-full border border-input bg-background/80 px-2 text-muted-foreground shadow-xs transition-colors pointer-coarse:after:absolute pointer-coarse:after:inset-1/2 pointer-coarse:after:-translate-1/2 pointer-coarse:after:min-h-10 pointer-coarse:after:min-w-9 hover:bg-muted/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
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
        side={props.side ?? "top"}
        className={cn(
          "w-[min(21rem,calc(100vw-1rem))]",
          hasAccountList &&
            "border border-gold-500/30 shadow-[0_24px_64px_-24px_rgba(0,0,0,0.75),0_0_0_1px_color-mix(in_srgb,var(--gold-500)_6%,transparent)]",
        )}
        viewportClassName="max-h-[min(36rem,calc(100dvh-2rem),var(--available-height,100dvh))] p-3"
        aria-label="Provider account"
      >
        {isClaude ? (
          <ClaudeAccountsPanel {...props} close={close} />
        ) : isSingleLoginDriver(activeProvider.driver) ? (
          <ProviderAccountHistoryPanel {...props} provider={activeProvider} close={close} />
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
              <div className="flex min-w-0 flex-1 flex-col">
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
                  {activeProvider.displayName ??
                    PROVIDER_DISPLAY_NAMES[activeProvider.driver] ??
                    String(activeProvider.driver)}
                </p>
              </div>
            </div>

            <ProviderAccountActionButton {...props} provider={activeProvider} close={close} />
          </div>
        )}
      </PopoverPopup>
    </Popover>
  );
});
