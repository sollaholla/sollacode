import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  PROVIDER_SETUP_VERSION,
  type EnvironmentId,
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  LogInIcon,
  RefreshCwIcon,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { usePrimarySettings, useUpdatePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { usePrimaryEnvironment } from "../../state/environments";
import { primaryServerProvidersAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderSettingsAuthDialog } from "../settings/ProviderSettingsSignIn";
import { notificationDisplayText } from "@t3tools/client-runtime/state/thread-notifications";
import { RedactedInlineText, RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { withFirstRunTransition } from "./firstRunTransition";
import {
  buildProviderSetupEnablementPatch,
  defaultProviderSetupSelection,
  deriveProviderSetupNeed,
  deriveProviderSetupOptions,
  describeProviderSetupDetection,
  isProviderDetected,
  isProviderSetupChecking,
  providerSetupDetectedAccount,
  type ProviderSetupNeed,
  type ProviderSetupOption,
} from "./providerSetup.logic";
import { useIsomorphicLayoutEffect } from "~/hooks/useLatestRef";

/**
 * First-run provider setup: choose which providers to turn on, then install
 * or sign in to each one. Every step can be skipped; finishing or skipping
 * records the setup version so it does not open again.
 */
export function ProviderSetup({ onDone }: { readonly onDone: () => void }) {
  const environment = usePrimaryEnvironment();
  const settings = usePrimarySettings();
  const updateSettings = useUpdatePrimarySettings();
  const providers = useAtomValue(primaryServerProvidersAtom);
  const options = useMemo(
    () => deriveProviderSetupOptions({ settings, providers }),
    [providers, settings],
  );
  const [step, setStep] = useState<"choose" | "sign-in">("choose");
  // Follows detection until the person changes a box, then holds their choice.
  const [explicitSelection, setExplicitSelection] =
    useState<ReadonlySet<ProviderDriverKind> | null>(null);
  const selection = explicitSelection ?? defaultProviderSetupSelection(options);
  const [chosen, setChosen] = useState<ReadonlyArray<ProviderDriverKind>>([]);
  const [savingSelection, setSavingSelection] = useState(false);

  const finish = useCallback(() => {
    void updateSettings({ providerSetupVersion: PROVIDER_SETUP_VERSION });
    onDone();
  }, [onDone, updateSettings]);

  const toggle = (driver: ProviderDriverKind, checked: boolean) => {
    const next = new Set(selection);
    if (checked) next.add(driver);
    else next.delete(driver);
    setExplicitSelection(next);
  };

  const continueToSignIn = async () => {
    if (savingSelection) return;
    const patch = buildProviderSetupEnablementPatch({ settings, options, selection });
    if (patch) {
      setSavingSelection(true);
      try {
        const saved = await updateSettings(patch);
        if (!saved) return;
      } finally {
        setSavingSelection(false);
      }
    }
    setChosen(options.filter((option) => selection.has(option.driver)).map((o) => o.driver));
    withFirstRunTransition(() => setStep("sign-in"));
  };

  const chosenOptions = options.filter((option) => chosen.includes(option.driver));
  const detectedCount = options.filter(isProviderDetected).length;

  return (
    <div
      className="mx-auto flex min-h-full w-full max-w-2xl flex-1 flex-col px-5 pt-6 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:px-8 sm:pt-12"
      data-testid="provider-setup"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center rounded-full border border-border/75 bg-muted/55 px-2.5 py-0.5 text-caption font-medium tracking-wide text-muted-foreground">
            Step {step === "choose" ? 1 : 2} of 2
          </span>
          <span className="text-xs text-muted-foreground">
            {step === "choose" ? "Choose AI tools" : "Connect accounts"}
          </span>
        </div>
        {step === "choose" && detectedCount > 0 ? (
          <Badge variant="secondary" size="sm">
            {detectedCount} found on this computer
          </Badge>
        ) : null}
      </div>
      {step === "choose" ? (
        <>
          <h1 className="mt-3 text-2xl font-semibold tracking-tight text-foreground sm:text-4xl">
            Which AI tools do you use?
          </h1>
          <p className="mt-3 max-w-xl text-sm leading-relaxed text-muted-foreground sm:text-[15px]">
            Turn on the AI tools you want in Solla Code. Anything already installed is preselected
            for you, and you can change this anytime in Settings.
          </p>
          <ul
            aria-label="AI tools"
            className="mt-6 divide-y divide-border/75 overflow-hidden rounded-2xl border border-border/80 bg-card/65 shadow-2xs"
          >
            {options.map((option) => (
              <ProviderChoiceRow
                key={option.driver}
                option={option}
                checked={selection.has(option.driver)}
                onCheckedChange={(checked) => toggle(option.driver, checked)}
              />
            ))}
          </ul>
          <div className="sticky bottom-0 -mx-5 mt-auto flex flex-wrap items-center justify-between gap-3 border-t border-border/60 bg-background/90 px-5 pt-4 pb-2 backdrop-blur-md sm:-mx-8 sm:mt-6 sm:px-8 sm:py-4">
            <Button variant="ghost" onClick={finish}>
              Skip setup
            </Button>
            <div className="flex items-center gap-3">
              {selection.size === 0 ? (
                <span className="text-xs text-muted-foreground">Choose at least one</span>
              ) : null}
              <Button
                size="lg"
                disabled={selection.size === 0 || savingSelection}
                onClick={() => void continueToSignIn()}
              >
                {savingSelection ? "Saving…" : "Continue"}
                <ArrowRightIcon aria-hidden className="size-4" />
              </Button>
            </div>
          </div>
        </>
      ) : (
        <ProviderSignInStep
          options={chosenOptions}
          environmentId={environment?.environmentId ?? null}
          environmentLabel={environment?.label ?? "this computer"}
          onBack={() => withFirstRunTransition(() => setStep("choose"))}
          onFinish={finish}
        />
      )}
    </div>
  );
}

function ProviderIcon({ option }: { readonly option: ProviderSetupOption }) {
  const Icon = option.definition.icon;
  return (
    <span className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-border/65 bg-muted/55 shadow-2xs">
      <Icon aria-hidden className="size-4.5 text-foreground/85" />
    </span>
  );
}

function ProviderChoiceRow({
  option,
  checked,
  onCheckedChange,
}: {
  readonly option: ProviderSetupOption;
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
}) {
  const detectedAccount = providerSetupDetectedAccount(option);
  const detected = isProviderDetected(option);
  const checking = isProviderSetupChecking(option);
  const checkboxId = useId();
  return (
    <li>
      <div
        className={cn(
          "flex items-center gap-3.5 px-4 py-3.5 transition-colors sm:px-5",
          checked ? "bg-gold-500/[0.05] hover:bg-gold-500/[0.08]" : "hover:bg-muted/35",
        )}
      >
        <span className="shrink-0" aria-hidden>
          <ProviderIcon option={option} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <label
              htmlFor={checkboxId}
              className="cursor-pointer text-sm font-medium text-foreground"
            >
              {option.definition.label}
            </label>
            {option.definition.badgeLabel ? (
              <Badge variant="warning" size="sm">
                {option.definition.badgeLabel}
              </Badge>
            ) : null}
            {detected ? (
              <Badge variant="secondary" size="sm">
                {detectedAccount ? "Connected" : "Installed"}
              </Badge>
            ) : checking ? (
              <span className="inline-flex items-center gap-1 text-caption text-muted-foreground">
                <Spinner className="size-2.5" />
                Checking…
              </span>
            ) : null}
          </div>
          <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5 text-xs text-muted-foreground">
            {detectedAccount ? (
              <>
                <span>Signed in as</span>
                <span className="inline-flex min-w-0">
                  <RedactedSensitiveText
                    inline
                    value={detectedAccount}
                    ariaLabel={`Toggle ${option.definition.label} account visibility`}
                    revealTooltip="Click to reveal account"
                    hideTooltip="Click to hide account"
                    confirmationMessage={`Reveal the ${option.definition.label} account? Make sure nobody else can see your screen.`}
                  />
                </span>
              </>
            ) : (
              <span className="truncate">{describeProviderSetupDetection(option)}</span>
            )}
          </div>
        </div>
        <Checkbox
          id={checkboxId}
          checked={checked}
          onCheckedChange={(next) => onCheckedChange(next === true)}
        />
      </div>
    </li>
  );
}

function ProviderSignInStep({
  options,
  environmentId,
  environmentLabel,
  onBack,
  onFinish,
}: {
  readonly options: ReadonlyArray<ProviderSetupOption>;
  readonly environmentId: EnvironmentId | null;
  readonly environmentLabel: string;
  readonly onBack: () => void;
  readonly onFinish: () => void;
}) {
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const updateProvider = useAtomCommand(serverEnvironment.updateProvider, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState<ReadonlySet<ProviderInstanceId>>(new Set());
  const [signingInInstanceId, setSigningInInstanceId] = useState<ProviderInstanceId | null>(null);
  const signingIn = signingInInstanceId
    ? (options.find((option) => option.instanceId === signingInInstanceId) ?? null)
    : null;
  const needs = options.map((option) => ({ option, need: deriveProviderSetupNeed(option) }));
  const pendingCount = needs.filter(({ need }) => need.kind !== "ready").length;

  const withBusy = useCallback(
    async (instanceId: ProviderInstanceId, work: () => Promise<void>) => {
      setBusy((current) => new Set(current).add(instanceId));
      try {
        await work();
      } finally {
        setBusy((current) => {
          const next = new Set(current);
          next.delete(instanceId);
          return next;
        });
      }
    },
    [],
  );

  const refresh = useCallback(
    (instanceId: ProviderInstanceId) =>
      withBusy(instanceId, async () => {
        if (!environmentId) return;
        await refreshProviders({ environmentId, input: { instanceId } });
      }),
    [environmentId, refreshProviders, withBusy],
  );

  const install = (option: ProviderSetupOption) =>
    withBusy(option.instanceId, async () => {
      if (!environmentId) return;
      const result = await updateProvider({
        environmentId,
        input: { provider: option.driver, instanceId: option.instanceId, action: "install" },
      });
      if (result._tag === "Failure") {
        toastManager.add({
          type: "error",
          title: `Could not install ${option.definition.label}`,
          description: (() => {
            const error = squashAtomCommandFailure(result);
            return error instanceof Error ? error.message : "The install did not start.";
          })(),
        });
        return;
      }
      await refreshProviders({ environmentId, input: { instanceId: option.instanceId } });
    });

  // Terminal and browser sign-ins finish outside this window; check again
  // when the person comes back instead of polling.
  const unresolvedIdsRef = useRef<ReadonlyArray<ProviderInstanceId>>([]);
  useIsomorphicLayoutEffect(() => {
    unresolvedIdsRef.current = needs
      .filter(({ need }) => need.kind.startsWith("sign-in") || need.kind === "attention")
      .map(({ option }) => option.instanceId);
  });
  useEffect(() => {
    const onFocus = () => {
      for (const instanceId of unresolvedIdsRef.current) void refresh(instanceId);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

  return (
    <>
      <h1 className="mt-3 text-2xl font-semibold tracking-tight text-foreground sm:text-4xl">
        Sign in to your tools
      </h1>
      <p className="mt-3 max-w-xl text-sm leading-relaxed text-muted-foreground sm:text-[15px]">
        Each AI tool uses its own account on {notificationDisplayText(environmentLabel)}. No
        separate Solla Code account is needed.
      </p>
      <ul
        aria-label="Provider sign-in"
        className="mt-6 divide-y divide-border/75 overflow-hidden rounded-2xl border border-border/80 bg-card/65 shadow-2xs"
      >
        {needs.map(({ option, need }) => (
          <ProviderSignInRow
            key={option.driver}
            option={option}
            need={need}
            busy={environmentId === null || busy.has(option.instanceId)}
            environmentLabel={environmentLabel}
            onInstall={() => void install(option)}
            onRefresh={() => void refresh(option.instanceId)}
            onSignIn={() => setSigningInInstanceId(option.instanceId)}
          />
        ))}
      </ul>
      {pendingCount > 0 ? (
        <p className="mt-4 text-xs leading-relaxed text-muted-foreground">
          You can finish connecting remaining accounts anytime in Settings → Providers.
        </p>
      ) : null}
      <div className="sticky bottom-0 -mx-5 mt-auto flex flex-wrap items-center justify-between gap-3 border-t border-border/60 bg-background/90 px-5 pt-4 pb-2 backdrop-blur-md sm:-mx-8 sm:mt-6 sm:px-8 sm:py-4">
        <Button variant="ghost" onClick={onBack}>
          <ArrowLeftIcon aria-hidden className="size-4" /> Back
        </Button>
        <Button size="lg" onClick={onFinish}>
          {pendingCount > 0 ? "Continue for now" : "Continue"}
          <ArrowRightIcon aria-hidden className="size-4" />
        </Button>
      </div>
      {signingIn && environmentId ? (
        <ProviderSettingsAuthDialog
          key={`${environmentId}:${signingIn.instanceId}`}
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          instanceId={signingIn.instanceId}
          displayName={signingIn.definition.label}
          provider={signingIn.provider}
          onClose={() => {
            const instanceId = signingIn.instanceId;
            setSigningInInstanceId(null);
            void refresh(instanceId);
          }}
        />
      ) : null}
    </>
  );
}

function ProviderSignInRow({
  option,
  need,
  busy,
  environmentLabel,
  onInstall,
  onRefresh,
  onSignIn,
}: {
  readonly option: ProviderSetupOption;
  readonly need: ProviderSetupNeed;
  readonly busy: boolean;
  readonly environmentLabel: string;
  readonly onInstall: () => void;
  readonly onRefresh: () => void;
  readonly onSignIn: () => void;
}) {
  const label = option.definition.label;
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
    onError: (error) =>
      toastManager.add({ type: "error", title: "Could not copy", description: error.message }),
  });
  const checkAgain = (
    <Button variant="ghost" size="sm" disabled={busy} onClick={onRefresh}>
      <RefreshCwIcon aria-hidden className={cn("size-3.5", busy && "animate-spin")} />
      Check again
    </Button>
  );
  const copyButton = (command: string) => (
    <Button variant="outline" size="sm" onClick={() => copyToClipboard(command)}>
      {isCopied ? (
        <CheckIcon aria-hidden className="size-3.5" />
      ) : (
        <CopyIcon aria-hidden className="size-3.5" />
      )}
      {isCopied ? "Copied" : "Copy command"}
    </Button>
  );

  let detail: ReactNode;
  let actions: ReactNode = null;
  const safeHostLabel = notificationDisplayText(environmentLabel);
  switch (need.kind) {
    case "checking":
      detail = (
        <span className="inline-flex items-center gap-1.5">
          <Spinner className="size-3" /> Checking {safeHostLabel}…
        </span>
      );
      break;
    case "installing":
      detail = (
        <span className="inline-flex items-center gap-1.5">
          <Spinner className="size-3" /> Installing…
        </span>
      );
      break;
    case "ready":
      detail = (
        <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-muted-foreground">
          <CheckIcon aria-hidden className="size-3.5 text-gold-600 dark:text-gold-400" />
          {need.account ? (
            <>
              <span>Signed in as</span>
              <RedactedSensitiveText
                inline
                value={need.account}
                ariaLabel={`Toggle ${label} account visibility`}
                revealTooltip="Click to reveal account"
                hideTooltip="Click to hide account"
                confirmationMessage={`Reveal the ${label} account? Make sure nobody else can see your screen.`}
              />
            </>
          ) : (
            "Ready"
          )}
        </span>
      );
      break;
    case "install":
      detail = need.error ? (
        <RedactedInlineText text={need.error} />
      ) : need.canInstall ? (
        `Not installed on ${safeHostLabel}.`
      ) : need.command ? (
        `Not installed. Run this command in a terminal on ${safeHostLabel}, then check again: ${need.command}`
      ) : (
        `Not installed. Install ${label} on ${safeHostLabel}, then check again.`
      );
      actions = need.canInstall ? (
        <Button size="sm" disabled={busy} onClick={onInstall}>
          <DownloadIcon aria-hidden className="size-3.5" />
          Install
        </Button>
      ) : (
        <>
          {need.command ? copyButton(need.command) : null}
          {checkAgain}
        </>
      );
      break;
    case "sign-in-in-app":
      detail = need.repair ? "Sign-in needs repair." : "Not signed in.";
      actions = (
        <Button size="sm" disabled={busy} onClick={onSignIn}>
          <LogInIcon aria-hidden className="size-3.5" />
          {need.repair ? "Repair sign-in" : "Sign in"}
        </Button>
      );
      break;
    case "sign-in-terminal":
      detail = (
        <>
          Sign in by running{" "}
          <code className="rounded bg-muted px-1 py-0.5 font-mono text-caption text-foreground">
            {need.command}
          </code>{" "}
          in a terminal on {safeHostLabel}.
        </>
      );
      actions = (
        <>
          {copyButton(need.command)}
          {checkAgain}
        </>
      );
      break;
    case "sign-in-settings":
      detail = `Sign in to ${label} from Settings → Providers.`;
      actions = (
        <Button variant="outline" size="sm" render={<Link to="/settings/providers" />}>
          Open Settings
        </Button>
      );
      break;
    case "attention":
      detail = <RedactedInlineText text={need.detail} />;
      actions = checkAgain;
      break;
  }

  return (
    <li className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:px-5">
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <ProviderIcon option={option} />
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground">{label}</p>
          <p
            role={need.kind === "install" && need.error ? "alert" : undefined}
            className={cn(
              "mt-0.5 text-xs leading-relaxed break-words",
              need.kind === "install" && need.error ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {detail}
          </p>
        </div>
      </div>
      {actions ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2 sm:justify-end">{actions}</div>
      ) : null}
    </li>
  );
}
