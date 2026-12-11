import { notificationDisplayText } from "@t3tools/client-runtime/state/thread-notifications";
import { isAgentsProjectId } from "@t3tools/shared/vmAgents";
import { isOrchestratorProjectId } from "@t3tools/shared/orchestratorIds";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  PROVIDER_DISPLAY_NAMES,
  type EnvironmentId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { LogInIcon } from "lucide-react";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { useLatestRef } from "~/hooks/useLatestRef";
import {
  providerAccountActionSurface,
  providerNeedsAccountRepair,
} from "../chat/providerAccountActions";
import { ProviderAccountActionDialog } from "../chat/ProviderAccountActionDialog";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useProviderSignInRequestStore } from "../../providerSignInRequestStore";
import { useListedProjects } from "../../state/entities";
import { usePrimaryEnvironment } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { RedactedInlineText } from "./RedactedSensitiveText";
import { ClaudeAccountsPanel } from "../chat/ProviderAccountSwitcher";
import {
  useChatProviderAccountSwitch,
  type PendingClaudeAccountLogin,
} from "../chat/useChatProviderAccountSwitch";
import { useClaudeAccountManagement } from "../chat/useClaudeAccountManagement";
import { ProviderAccountSwitchConfirmation } from "../chat/ProviderAccountSwitchConfirmation";
import {
  ProviderAccountSwitchOverlay,
  providerAccountSwitchDialogSubtitle,
} from "../chat/ProviderAccountSwitchOverlay";
import { isProviderAccountSwitchActive } from "../chat/providerAccountSwitchState";
import { Button } from "../ui/button";
import { Dialog, DialogDescription, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";

const EMPTY_PROVIDERS: ReadonlyArray<ServerProvider> = [];

/** Settings owns its sign-in surface, so account setup never requires a chat. */
export function ProviderSettingsSignIn(props: {
  readonly command: string;
  readonly displayName: string;
  readonly driver: ProviderDriverKind | string;
  readonly instanceId: ProviderInstanceId;
  readonly supportsAccountSwitch: boolean;
  readonly signedIn: boolean;
  readonly provider: ServerProvider | null;
  readonly onSelectClaudeAccount: (instanceId: ProviderInstanceId) => void;
}) {
  const environment = usePrimaryEnvironment();
  if (
    environment &&
    props.driver === "claudeAgent" &&
    props.provider &&
    props.supportsAccountSwitch
  ) {
    return (
      <SettingsClaudeAccounts
        key={`${environment.environmentId}:${props.instanceId}`}
        environmentId={environment.environmentId}
        environmentLabel={environment.label}
        displayName={props.displayName}
        provider={props.provider}
        signedIn={props.signedIn}
        onSelectAccount={props.onSelectClaudeAccount}
      />
    );
  }
  return (
    <ProviderSettingsNativeSignIn
      key={environment?.environmentId}
      {...props}
      environment={environment}
    />
  );
}

interface SettingsClaudeAccountsContextValue {
  readonly openChooser: (instanceId: ProviderInstanceId) => void;
  readonly startSignIn: (instanceId: ProviderInstanceId) => void;
  readonly showSignIn: () => void;
  readonly hiddenActiveInstanceId: ProviderInstanceId | null;
}

const SettingsClaudeAccountsContext = createContext<SettingsClaudeAccountsContextValue | null>(
  null,
);

/**
 * Owns one Claude account-switch controller for the Settings providers list so
 * multiple expanded Claude cards share a single chooser/sign-in dialog and
 * never steal chat-route sign-in requests.
 */
export function SettingsClaudeAccountsProvider(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly onSelectAccount: (
    fromInstanceId: ProviderInstanceId | null,
    toInstanceId: ProviderInstanceId,
  ) => void;
  readonly children: ReactNode;
}) {
  const { environmentId, environmentLabel, onSelectAccount, children } = props;
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_PROVIDERS;
  const claudeInstanceIds = useMemo(
    () =>
      providers
        .filter((provider) => provider.enabled && provider.driver === "claudeAgent")
        .map((provider) => provider.instanceId),
    [providers],
  );
  const [activeCardInstanceId, setActiveCardInstanceId] = useState<ProviderInstanceId | null>(null);
  useEffect(() => {
    setActiveCardInstanceId(null);
  }, [environmentId]);
  const newClaudeAccountLoginRef = useRef<PendingClaudeAccountLogin | null>(null);
  const accountSwitch = useChatProviderAccountSwitch({
    environmentId,
    providerStatuses: providers,
    activeProviderStatus: null,
    discoverOtherClaudeAccounts: false,
    discoverInstanceIds: claudeInstanceIds,
    consumeSignInRequests: false,
    newClaudeAccountLoginRef,
  });
  const { addingClaudeAccount, addClaudeAccount, removeClaudeAccount } = useClaudeAccountManagement(
    {
      environmentId,
      providerStatuses: providers,
      newClaudeAccountLoginRef,
      providerAccountSwitch: accountSwitch.providerAccountSwitch,
      beginProviderAccountSwitch: accountSwitch.beginProviderAccountSwitch,
      onAccountAddedAndSignedIn: (instanceId) => onSelectAccount(activeCardInstanceId, instanceId),
    },
  );
  const flow = accountSwitch.providerAccountSwitch;
  const showFlow = flow !== null && !accountSwitch.providerAccountSwitchHidden;
  const hiddenActiveInstanceId =
    flow !== null &&
    accountSwitch.providerAccountSwitchHidden &&
    isProviderAccountSwitchActive(flow)
      ? flow.instanceId
      : null;

  const contextValue = useMemo<SettingsClaudeAccountsContextValue>(
    () => ({
      openChooser: (instanceId) => {
        setActiveCardInstanceId(instanceId);
        accountSwitch.requestProviderAccountSwitch(instanceId, "choose");
      },
      startSignIn: (instanceId) => {
        setActiveCardInstanceId(instanceId);
        void accountSwitch.beginProviderAccountSwitch(instanceId);
      },
      showSignIn: accountSwitch.showProviderAccountSwitch,
      hiddenActiveInstanceId,
    }),
    [accountSwitch, hiddenActiveInstanceId],
  );

  return (
    <SettingsClaudeAccountsContext.Provider value={contextValue}>
      {children}
      <ProviderAccountActionDialog
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        pending={accountSwitch.pendingProviderAccountAction}
        providers={providers}
        onClose={accountSwitch.clearPendingProviderAccountSwitch}
        onConfirm={accountSwitch.confirmProviderAccountSwitch}
        renderClaudeAccounts={(target, close) => (
          <ClaudeAccountsPanel
            environmentId={environmentId}
            providers={providers}
            activeInstanceId={activeCardInstanceId ?? target.instanceId}
            reauthInstanceId={target.instanceId}
            activeSwitch={flow}
            close={close}
            onOpenAccountSettings={(instanceId) =>
              onSelectAccount(activeCardInstanceId ?? target.instanceId, instanceId)
            }
            onAddAccount={addClaudeAccount}
            addingAccount={addingClaudeAccount}
            onRemoveAccount={removeClaudeAccount}
            onSignInAccount={accountSwitch.beginProviderAccountSwitch}
            onSwitchUser={accountSwitch.requestProviderAccountSwitch}
            onShowAccountSwitch={accountSwitch.showProviderAccountSwitch}
          />
        )}
      />
      {showFlow ? (
        <Dialog open onOpenChange={(next) => !next && accountSwitch.dismissProviderAccountSwitch()}>
          <DialogPopup showCloseButton={false} className="max-h-[90dvh] max-w-xl overflow-y-auto">
            <DialogHeader>
              <DialogTitle>
                Sign in to{" "}
                {providers.find((account) => account.instanceId === flow.instanceId)?.displayName ??
                  "Claude"}
              </DialogTitle>
              <DialogDescription>
                {providerAccountSwitchDialogSubtitle({
                  environmentLabel,
                  state: flow,
                  canOpenHere: accountSwitch.providerAuthOpensHere,
                })}
              </DialogDescription>
            </DialogHeader>
            <div className="px-5 pb-5">
              <ProviderAccountSwitchOverlay
                embedded
                environmentLabel={environmentLabel}
                state={flow}
                provider={
                  providers.find((account) => account.instanceId === flow.instanceId) ?? null
                }
                cancelling={accountSwitch.providerAccountSwitchCancelling}
                submittingCode={accountSwitch.providerAccountSwitchSubmittingCode}
                onCancel={() => void accountSwitch.cancelActiveProviderAccountSwitch()}
                onDismiss={accountSwitch.dismissProviderAccountSwitch}
                onOpenAuthLink={accountSwitch.openProviderAuthenticationLink}
                onOpenAuthLinkHere={
                  accountSwitch.providerAuthOpensHere
                    ? accountSwitch.openProviderAuthenticationLinkHere
                    : undefined
                }
                onRetry={accountSwitch.retryProviderAccountSwitch}
                onSubmitAuthCode={accountSwitch.submitActiveProviderAuthenticationCode}
              />
            </div>
          </DialogPopup>
        </Dialog>
      ) : null}
    </SettingsClaudeAccountsContext.Provider>
  );
}

function SettingsClaudeAccountsCard(props: {
  readonly environmentLabel: string;
  readonly displayName: string;
  readonly provider: ServerProvider;
  readonly signedIn: boolean;
  readonly controller: SettingsClaudeAccountsContextValue;
}) {
  const { environmentLabel, displayName, provider, signedIn, controller } = props;
  const host = notificationDisplayText(environmentLabel);
  const resolvedName = provider.displayName?.trim() || displayName;
  const needsRepair = providerNeedsAccountRepair(provider);
  const hasHiddenActiveFlow = controller.hiddenActiveInstanceId === provider.instanceId;
  const buttonLabel = hasHiddenActiveFlow
    ? "Finish signing in"
    : needsRepair
      ? "Repair sign-in"
      : signedIn
        ? "Switch account"
        : `Sign in to ${resolvedName}`;
  const buttonAriaLabel = hasHiddenActiveFlow
    ? `Finish signing in to ${resolvedName}`
    : needsRepair
      ? `Repair sign-in for ${resolvedName}`
      : signedIn
        ? `Switch ${resolvedName} account`
        : `Sign in to ${resolvedName}`;
  return (
    <div className="rounded-lg border border-border/60 bg-muted/20 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">
          {needsRepair ? "Repair sign-in" : "Account"}
        </span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-label={buttonAriaLabel}
          onClick={() =>
            hasHiddenActiveFlow
              ? controller.showSignIn()
              : signedIn
                ? controller.openChooser(provider.instanceId)
                : controller.startSignIn(provider.instanceId)
          }
        >
          <LogInIcon className="size-3.5" />
          {buttonLabel}
        </Button>
      </div>
      <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
        {needsRepair
          ? `${resolvedName} sign-in on ${host} needs repair. Confirm replacing the saved credential to sign in again.`
          : `Sign-in runs on ${host}, where ${resolvedName} is installed.`}
      </p>
    </div>
  );
}

function SettingsClaudeAccounts(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly displayName: string;
  readonly provider: ServerProvider;
  readonly signedIn: boolean;
  readonly onSelectAccount: (instanceId: ProviderInstanceId) => void;
}) {
  const shared = useContext(SettingsClaudeAccountsContext);
  if (shared) {
    return (
      <SettingsClaudeAccountsCard
        environmentLabel={props.environmentLabel}
        displayName={props.displayName}
        provider={props.provider}
        signedIn={props.signedIn}
        controller={shared}
      />
    );
  }
  return (
    <SettingsClaudeAccountsProvider
      environmentId={props.environmentId}
      environmentLabel={props.environmentLabel}
      onSelectAccount={(_from, to) => props.onSelectAccount(to)}
    >
      <SettingsClaudeAccountsInner
        environmentLabel={props.environmentLabel}
        displayName={props.displayName}
        provider={props.provider}
        signedIn={props.signedIn}
      />
    </SettingsClaudeAccountsProvider>
  );
}

function SettingsClaudeAccountsInner(props: {
  readonly environmentLabel: string;
  readonly displayName: string;
  readonly provider: ServerProvider;
  readonly signedIn: boolean;
}) {
  const controller = useContext(SettingsClaudeAccountsContext)!;
  return <SettingsClaudeAccountsCard {...props} controller={controller} />;
}

function ProviderSettingsNativeSignIn(
  props: Parameters<typeof ProviderSettingsSignIn>[0] & {
    readonly environment: ReturnType<typeof usePrimaryEnvironment>;
  },
) {
  if (!props.environment) {
    const needsCredentialRepair = providerNeedsAccountRepair(props.provider ?? undefined);
    const replacesLogin =
      props.signedIn ||
      providerAccountActionSurface(props.provider ?? undefined, "sign-in") === "confirmation";
    const label = needsCredentialRepair
      ? "Repair sign-in"
      : replacesLogin
        ? "Switch user"
        : `Sign in to ${props.displayName}`;
    return (
      <div className="rounded-lg border border-border/60 bg-muted/20 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground">
            {needsCredentialRepair ? "Repair sign-in" : replacesLogin ? "Switch user" : "Sign in"}
          </span>
          <Button type="button" size="sm" variant="outline" disabled aria-label={label}>
            <LogInIcon className="size-3.5" />
            {label}
          </Button>
        </div>
        <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
          Connect a computer before signing in.
        </p>
      </div>
    );
  }
  return <ProviderSettingsNativeSignInConnected {...props} environment={props.environment} />;
}

function ProviderSettingsNativeSignInConnected(
  props: Parameters<typeof ProviderSettingsSignIn>[0] & {
    readonly environment: NonNullable<ReturnType<typeof usePrimaryEnvironment>>;
  },
) {
  const { environment } = props;
  const projects = useListedProjects();
  const openThread = useNewThreadHandler();
  const navigate = useNavigate();
  const requestSignIn = useProviderSignInRequestStore((state) => state.request);
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const newClaudeAccountLoginRef = useRef<PendingClaudeAccountLogin | null>(null);
  const envProviders = useMemo(
    () => (props.provider ? [props.provider] : EMPTY_PROVIDERS),
    [props.provider],
  );
  const accountSwitch = useChatProviderAccountSwitch({
    environmentId: environment.environmentId,
    providerStatuses: envProviders,
    activeProviderStatus: props.supportsAccountSwitch ? props.provider : null,
    discoverOtherClaudeAccounts: false,
    discoverHostSwitches: props.supportsAccountSwitch,
    consumeSignInRequests: false,
    newClaudeAccountLoginRef,
  });

  const matchingProject = projects.find(
    (project) =>
      project.environmentId === environment.environmentId &&
      !isOrchestratorProjectId(project.id) &&
      !isAgentsProjectId(project.id),
  );
  const needsProject = !props.supportsAccountSwitch && !matchingProject;
  const needsCredentialRepair = providerNeedsAccountRepair(props.provider ?? undefined);
  const replacesLogin =
    props.signedIn ||
    providerAccountActionSurface(props.provider ?? undefined, "sign-in") === "confirmation";
  const flow = accountSwitch.providerAccountSwitch;
  const hasHiddenActiveFlow =
    flow !== null &&
    accountSwitch.providerAccountSwitchHidden &&
    isProviderAccountSwitchActive(flow);
  const showFlow = flow !== null && !accountSwitch.providerAccountSwitchHidden;
  const host = notificationDisplayText(environment.label);
  const label = hasHiddenActiveFlow
    ? "Finish signing in"
    : needsCredentialRepair
      ? "Repair sign-in"
      : replacesLogin
        ? "Switch user"
        : `Sign in to ${props.displayName}`;
  const buttonAriaLabel = launching
    ? undefined
    : needsProject
      ? `Add a project to sign in to ${props.displayName}`
      : hasHiddenActiveFlow
        ? `Finish signing in to ${props.displayName}`
        : needsCredentialRepair
          ? `Repair sign-in for ${props.displayName}`
          : replacesLogin
            ? `Switch ${props.displayName} user`
            : `Sign in to ${props.displayName}`;
  const driverKey = (props.provider?.driver ?? props.driver) as ProviderDriverKind;
  const providerDisplayName = PROVIDER_DISPLAY_NAMES[driverKey] ?? props.driver;

  const launchTerminalSignIn = async () => {
    if (launching) return;
    setLaunching(true);
    setError(null);
    requestSignIn({
      environmentId: environment.environmentId,
      instanceId: props.instanceId,
      driver: props.driver,
      displayName: props.displayName,
      command: props.command,
      supportsAccountSwitch: false,
    });
    try {
      if (matchingProject) {
        await openThread(scopeProjectRef(environment.environmentId, matchingProject.id));
      } else {
        await navigate({ to: "/" });
      }
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not open the sign-in terminal. Try again.",
      );
    } finally {
      setLaunching(false);
    }
  };

  return (
    <div className="rounded-lg border border-border/60 bg-muted/20 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">
          {needsCredentialRepair ? "Repair sign-in" : replacesLogin ? "Switch user" : "Sign in"}
        </span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={launching}
          aria-label={buttonAriaLabel}
          onClick={() => {
            if (!props.supportsAccountSwitch) {
              void launchTerminalSignIn();
            } else if (hasHiddenActiveFlow) {
              accountSwitch.showProviderAccountSwitch();
            } else if (replacesLogin) {
              accountSwitch.requestProviderAccountSwitch(props.instanceId, "reauthenticate");
            } else {
              void accountSwitch.beginProviderAccountSwitch(props.instanceId);
            }
          }}
        >
          <LogInIcon className="size-3.5" />
          {launching ? "Opening…" : needsProject ? "Add a project to sign in" : label}
        </Button>
      </div>
      <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
        {needsProject
          ? `${props.displayName} uses a terminal to sign in. Choose a project on ${host} first; sign-in will continue there.`
          : needsCredentialRepair
            ? props.supportsAccountSwitch
              ? `${props.displayName} sign-in on ${host} needs repair. Confirm replacing the saved credential to sign in again.`
              : `${props.displayName} sign-in on ${host} needs repair. Open a terminal on ${host} to sign in again.`
            : `Sign-in runs on ${host}, where ${props.displayName} is installed.`}
      </p>
      {error ? (
        <p role="alert" className="mt-2 text-xs text-destructive">
          <RedactedInlineText text={error} />
        </p>
      ) : null}
      <ProviderAccountSwitchConfirmation
        open={accountSwitch.pendingProviderAccountAction?.surface === "confirmation"}
        mode={needsCredentialRepair ? "repair" : "switch"}
        environmentLabel={environment.label}
        authenticationPaused={false}
        displayName={props.displayName}
        providerName={providerDisplayName}
        onClose={accountSwitch.clearPendingProviderAccountSwitch}
        onConfirm={accountSwitch.confirmProviderAccountSwitch}
      />
      {showFlow ? (
        <Dialog open onOpenChange={(open) => !open && accountSwitch.dismissProviderAccountSwitch()}>
          <DialogPopup showCloseButton={false} className="max-h-[90dvh] max-w-xl overflow-y-auto">
            <DialogHeader>
              <DialogTitle>Sign in to {props.displayName}</DialogTitle>
              <DialogDescription>
                {providerAccountSwitchDialogSubtitle({
                  environmentLabel: environment.label,
                  state: flow,
                  canOpenHere: accountSwitch.providerAuthOpensHere,
                })}
              </DialogDescription>
            </DialogHeader>
            <div className="px-5 pb-5">
              <ProviderAccountSwitchOverlay
                embedded
                environmentLabel={environment.label}
                state={flow}
                provider={props.provider}
                cancelling={accountSwitch.providerAccountSwitchCancelling}
                submittingCode={accountSwitch.providerAccountSwitchSubmittingCode}
                onCancel={() => void accountSwitch.cancelActiveProviderAccountSwitch()}
                onDismiss={accountSwitch.dismissProviderAccountSwitch}
                onOpenAuthLink={accountSwitch.openProviderAuthenticationLink}
                onOpenAuthLinkHere={
                  accountSwitch.providerAuthOpensHere
                    ? accountSwitch.openProviderAuthenticationLinkHere
                    : undefined
                }
                onRetry={accountSwitch.retryProviderAccountSwitch}
                onSubmitAuthCode={accountSwitch.submitActiveProviderAuthenticationCode}
              />
            </div>
          </DialogPopup>
        </Dialog>
      ) : null}
    </div>
  );
}

export function ProviderSettingsAuthDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly displayName: string;
  readonly provider: ServerProvider | null;
  readonly onClose: () => void;
}) {
  const newClaudeAccountLoginRef = useRef<PendingClaudeAccountLogin | null>(null);
  const providers = useMemo(
    () => (props.provider ? [props.provider] : EMPTY_PROVIDERS),
    [props.provider],
  );
  const accountSwitch = useChatProviderAccountSwitch({
    environmentId: props.environmentId,
    providerStatuses: providers,
    activeProviderStatus: props.provider,
    discoverOtherClaudeAccounts: false,
    discoverHostSwitches: true,
    consumeSignInRequests: false,
    autoDismiss: false,
    newClaudeAccountLoginRef,
  });
  const [starting, setStarting] = useState(props.provider !== null);
  const startedKeyRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const onCloseRef = useLatestRef(props.onClose);
  const { beginProviderAccountSwitch } = accountSwitch;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const key = `${props.environmentId}:${props.instanceId}`;
    if (props.provider === null) {
      setStarting(false);
      return;
    }
    if (startedKeyRef.current === key) return;
    startedKeyRef.current = key;
    setStarting(true);
    void (async () => {
      try {
        await beginProviderAccountSwitch(props.instanceId);
      } catch {
        // Error state is reported by the hook; ensure starting clears below.
      } finally {
        if (mountedRef.current) setStarting(false);
      }
    })();
  }, [beginProviderAccountSwitch, props.environmentId, props.instanceId, props.provider]);

  const flow = accountSwitch.providerAccountSwitch;
  const terminalStatus =
    flow?.status === "succeeded" || flow?.status === "cancelled" ? flow.status : null;
  useEffect(() => {
    if (terminalStatus === null) return;
    const timeout = window.setTimeout(
      () => onCloseRef.current(),
      terminalStatus === "succeeded" ? 1_200 : 350,
    );
    return () => window.clearTimeout(timeout);
  }, [onCloseRef, terminalStatus]);

  const needsRepair = providerNeedsAccountRepair(props.provider ?? undefined);
  const providerDisplayName = props.provider
    ? (PROVIDER_DISPLAY_NAMES[props.provider.driver] ?? props.provider.driver)
    : undefined;

  if (accountSwitch.pendingProviderAccountAction?.surface === "confirmation") {
    return (
      <ProviderAccountSwitchConfirmation
        open
        mode={needsRepair ? "repair" : "switch"}
        environmentLabel={props.environmentLabel}
        authenticationPaused={false}
        displayName={props.displayName}
        {...(providerDisplayName ? { providerName: providerDisplayName } : {})}
        onClose={() => {
          accountSwitch.clearPendingProviderAccountSwitch();
          props.onClose();
        }}
        onConfirm={() => {
          setStarting(true);
          void accountSwitch.confirmProviderAccountSwitch().finally(() => setStarting(false));
        }}
      />
    );
  }

  const retry = () => {
    const failedIntent = accountSwitch.providerAccountSwitch?.intent;
    accountSwitch.dismissProviderAccountSwitch();
    if (props.provider === null) return;
    if (failedIntent === "reauthenticate") {
      accountSwitch.requestProviderAccountSwitch(props.instanceId, "reauthenticate");
      return;
    }
    setStarting(true);
    void accountSwitch.beginProviderAccountSwitch(props.instanceId).finally(() => {
      setStarting(false);
    });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogPopup showCloseButton={false} className="max-h-[90dvh] max-w-xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Sign in to {props.displayName}</DialogTitle>
          <DialogDescription>
            {providerAccountSwitchDialogSubtitle({
              environmentLabel: props.environmentLabel,
              state: flow,
              canOpenHere: accountSwitch.providerAuthOpensHere,
            })}
          </DialogDescription>
        </DialogHeader>
        <div className="px-5 pb-5">
          {flow ? (
            <ProviderAccountSwitchOverlay
              embedded
              environmentLabel={props.environmentLabel}
              state={flow}
              provider={props.provider}
              cancelling={accountSwitch.providerAccountSwitchCancelling}
              submittingCode={accountSwitch.providerAccountSwitchSubmittingCode}
              onCancel={() => void accountSwitch.cancelActiveProviderAccountSwitch()}
              onDismiss={props.onClose}
              onOpenAuthLink={accountSwitch.openProviderAuthenticationLink}
              onOpenAuthLinkHere={
                accountSwitch.providerAuthOpensHere
                  ? accountSwitch.openProviderAuthenticationLinkHere
                  : undefined
              }
              onRetry={retry}
              onSubmitAuthCode={accountSwitch.submitActiveProviderAuthenticationCode}
            />
          ) : (
            <div className="space-y-4 py-4">
              <p role="status" className="text-sm text-muted-foreground">
                {starting ? "Opening provider sign-in…" : "Sign-in did not start."}
              </p>
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={props.onClose}>
                  Close
                </Button>
                {!starting ? <Button onClick={retry}>Try again</Button> : null}
              </div>
            </div>
          )}
        </div>
      </DialogPopup>
    </Dialog>
  );
}
