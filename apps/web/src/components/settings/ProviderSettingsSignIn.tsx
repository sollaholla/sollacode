import { isAgentsProjectId } from "@t3tools/shared/vmAgents";
import { isOrchestratorProjectId } from "@t3tools/shared/orchestratorIds";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  PROVIDER_DISPLAY_NAMES,
  type EnvironmentId,
  type ProviderAccountAuthenticationIntent,
  type ProviderAccountSwitchState,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { LogInIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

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
import { useAtomCommand } from "../../state/use-atom-command";
import { ClaudeAccountsPanel } from "../chat/ProviderAccountSwitcher";
import {
  useChatProviderAccountSwitch,
  type PendingClaudeAccountLogin,
} from "../chat/useChatProviderAccountSwitch";
import { useClaudeAccountManagement } from "../chat/useClaudeAccountManagement";
import { ProviderAccountSwitchConfirmation } from "../chat/ProviderAccountSwitchConfirmation";
import { ProviderAccountSwitchOverlay } from "../chat/ProviderAccountSwitchOverlay";
import {
  isProviderAccountSwitchActive,
  reconcileProviderAccountSwitch,
} from "../chat/providerAccountSwitchState";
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

function SettingsClaudeAccounts(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly provider: ServerProvider;
  readonly signedIn: boolean;
  readonly onSelectAccount: (instanceId: ProviderInstanceId) => void;
}) {
  const { environmentId, environmentLabel, provider, onSelectAccount } = props;
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_PROVIDERS;
  const newClaudeAccountLoginRef = useRef<PendingClaudeAccountLogin | null>(null);
  const accountSwitch = useChatProviderAccountSwitch({
    environmentId,
    providerStatuses: providers,
    activeProviderStatus: provider,
    discoverOtherClaudeAccounts: false,
    newClaudeAccountLoginRef,
  });
  const { addClaudeAccount, removeClaudeAccount } = useClaudeAccountManagement({
    environmentId,
    providerStatuses: providers,
    newClaudeAccountLoginRef,
    providerAccountSwitch: accountSwitch.providerAccountSwitch,
    beginProviderAccountSwitch: accountSwitch.beginProviderAccountSwitch,
    onAccountAddedAndSignedIn: (instanceId) => onSelectAccount(instanceId),
  });
  const flow = accountSwitch.providerAccountSwitch;
  const showFlow = flow !== null && !accountSwitch.providerAccountSwitchHidden;

  return (
    <div className="rounded-lg border border-border/60 bg-muted/20 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">Account</span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => accountSwitch.requestProviderAccountSwitch(provider.instanceId)}
        >
          <LogInIcon className="size-3.5" />
          {props.signedIn ? "Switch account" : `Sign in to ${provider.displayName}`}
        </Button>
      </div>
      <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
        Sign-in runs on {environmentLabel}, where {provider.displayName} is installed.
      </p>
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
            activeInstanceId={provider.instanceId}
            reauthInstanceId={target.instanceId}
            activeSwitch={flow}
            close={close}
            onOpenAccountSettings={onSelectAccount}
            onAddAccount={addClaudeAccount}
            onRemoveAccount={removeClaudeAccount}
            onSignInAccount={accountSwitch.beginProviderAccountSwitch}
            onSwitchUser={accountSwitch.requestProviderAccountSwitch}
            onShowAccountSwitch={accountSwitch.showProviderAccountSwitch}
          />
        )}
      />
      {showFlow ? (
        <Dialog open onOpenChange={(next) => !next && accountSwitch.dismissProviderAccountSwitch()}>
          <DialogPopup className="max-h-[90dvh] max-w-xl overflow-y-auto">
            <DialogHeader>
              <DialogTitle>Claude sign-in</DialogTitle>
              <DialogDescription>Authentication runs on {environmentLabel}.</DialogDescription>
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
    </div>
  );
}

function ProviderSettingsNativeSignIn(
  props: Parameters<typeof ProviderSettingsSignIn>[0] & {
    readonly environment: ReturnType<typeof usePrimaryEnvironment>;
  },
) {
  const { environment } = props;
  const projects = useListedProjects();
  const openThread = useNewThreadHandler();
  const navigate = useNavigate();
  const requestSignIn = useProviderSignInRequestStore((state) => state.request);
  const [confirmationOpen, setConfirmationOpen] = useState(false);
  const [flowOpen, setFlowOpen] = useState<ProviderAccountAuthenticationIntent | null>(null);
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const matchingProject = projects.find(
    (project) =>
      project.environmentId === environment?.environmentId &&
      !isOrchestratorProjectId(project.id) &&
      !isAgentsProjectId(project.id),
  );
  const needsProject = !props.supportsAccountSwitch && !matchingProject;
  const needsCredentialRepair = providerNeedsAccountRepair(props.provider ?? undefined);
  const replacesLogin =
    props.signedIn ||
    providerAccountActionSurface(props.provider ?? undefined, "sign-in") === "confirmation";
  const label = needsCredentialRepair
    ? "Repair sign-in"
    : replacesLogin
      ? "Switch account"
      : `Sign in to ${props.displayName}`;

  const launchTerminalSignIn = async () => {
    if (!environment || launching) return;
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
          {replacesLogin ? "Change account" : "Sign in"}
        </span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!environment || launching}
          aria-label={needsProject ? `Add a project to sign in to ${props.displayName}` : label}
          onClick={() => {
            if (!props.supportsAccountSwitch) {
              void launchTerminalSignIn();
            } else if (replacesLogin) {
              setConfirmationOpen(true);
            } else {
              setFlowOpen("sign-in");
            }
          }}
        >
          <LogInIcon className="size-3.5" />
          {launching ? "Opening…" : needsProject ? "Add a project to sign in" : label}
        </Button>
      </div>
      <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
        {!environment
          ? "Connect a computer before signing in."
          : needsProject
            ? `${props.displayName} uses a terminal to sign in. Choose a project on ${environment.label} first; sign-in will continue there.`
            : needsCredentialRepair
              ? `The Muse credential file on ${environment.label} needs repair. Confirm an account replacement to sign in.`
              : `Sign-in runs on ${environment.label}, where ${props.displayName} is installed.`}
      </p>
      {error ? (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <ProviderAccountSwitchConfirmation
        open={confirmationOpen}
        environmentLabel={environment?.label ?? null}
        authenticationPaused={false}
        displayName={props.displayName}
        providerName={
          props.provider
            ? (PROVIDER_DISPLAY_NAMES[props.provider.driver] ?? props.provider.driver)
            : props.driver
        }
        instanceId={props.instanceId}
        onClose={() => setConfirmationOpen(false)}
        onConfirm={() => {
          setConfirmationOpen(false);
          setFlowOpen("reauthenticate");
        }}
      />
      {flowOpen && environment ? (
        <ProviderSettingsAuthDialog
          key={`${environment.environmentId}:${props.instanceId}`}
          environmentId={environment.environmentId}
          environmentLabel={environment.label}
          instanceId={props.instanceId}
          displayName={props.displayName}
          provider={props.provider}
          {...(flowOpen === "reauthenticate"
            ? {
                intent: "reauthenticate" as const,
                onRetryReauthentication: () => {
                  setFlowOpen(null);
                  setConfirmationOpen(true);
                },
              }
            : { intent: "sign-in" as const })}
          onClose={() => setFlowOpen(null)}
        />
      ) : null}
    </div>
  );
}

export function ProviderSettingsAuthDialog(
  props: {
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
    readonly instanceId: ProviderInstanceId;
    readonly displayName: string;
    readonly provider: ServerProvider | null;
    readonly onClose: () => void;
  } & (
    | { readonly intent?: "sign-in" }
    | { readonly intent: "reauthenticate"; readonly onRetryReauthentication: () => void }
  ),
) {
  const start = useAtomCommand(serverEnvironment.startProviderAccountSwitch, {
    reportFailure: false,
  });
  const get = useAtomCommand(serverEnvironment.getProviderAccountSwitch, { reportFailure: false });
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAccountSwitch, {
    reportFailure: false,
  });
  const submitCode = useAtomCommand(serverEnvironment.submitProviderAccountSwitchCode, {
    reportFailure: false,
  });
  const openLink = useAtomCommand(serverEnvironment.openProviderAccountSwitchAuthLink, {
    reportFailure: false,
  });
  const [flow, setFlow] = useState<ProviderAccountSwitchState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const startedRef = useRef(false);
  const generationRef = useRef(0);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const begin = useCallback(async () => {
    const generation = ++generationRef.current;
    setError(null);
    setFlow(null);
    setBusy(true);
    const result = await start({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId, intent: props.intent ?? "sign-in" },
    });
    if (!mountedRef.current || generation !== generationRef.current) return;
    setBusy(false);
    if (result._tag === "Failure") {
      setError(failureMessage(result));
    } else {
      setFlow(result.value);
    }
  }, [props.environmentId, props.instanceId, props.intent, start]);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    void begin();
  }, [begin]);

  const retry = () => {
    if (props.intent === "reauthenticate") {
      props.onRetryReauthentication();
    } else {
      void begin();
    }
  };

  const activeId = flow && isProviderAccountSwitchActive(flow) ? flow.id : null;
  useEffect(() => {
    if (!activeId) return;
    let disposed = false;
    let polling = false;
    let timer: number | undefined;
    const poll = async () => {
      if (disposed || polling || document.visibilityState === "hidden") return;
      polling = true;
      const result = await get({
        environmentId: props.environmentId,
        input: { instanceId: props.instanceId, switchId: activeId },
      });
      polling = false;
      if (disposed) return;
      if (result._tag !== "Failure")
        setFlow((current) => reconcileProviderAccountSwitch(current, activeId, result.value));
      timer = window.setTimeout(() => void poll(), 750);
    };
    const onVisibility = () => {
      window.clearTimeout(timer);
      void poll();
    };
    void poll();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [activeId, get, props.environmentId, props.instanceId]);

  const actOnFlow = async (action: "cancel" | "open" | "code", code?: string) => {
    if (!flow || busy) return false;
    const switchId = flow.id;
    const input = { instanceId: props.instanceId, switchId };
    setBusy(true);
    setError(null);
    if (action === "open") {
      const result = await openLink({ environmentId: props.environmentId, input });
      if (!mountedRef.current) return false;
      setBusy(false);
      if (result._tag === "Failure") setError(failureMessage(result));
      return result._tag !== "Failure";
    }
    const result =
      action === "cancel"
        ? await cancel({ environmentId: props.environmentId, input })
        : await submitCode({
            environmentId: props.environmentId,
            input: { ...input, code: code ?? "" },
          });
    if (!mountedRef.current) return false;
    setBusy(false);
    if (result._tag === "Failure") {
      setError(failureMessage(result));
      return false;
    }
    setFlow((current) => reconcileProviderAccountSwitch(current, switchId, result.value));
    return true;
  };

  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogPopup className="max-h-[90dvh] max-w-xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Sign in to {props.displayName}</DialogTitle>
          <DialogDescription>
            Authentication runs on {props.environmentLabel}. Complete the provider’s login there.
          </DialogDescription>
        </DialogHeader>
        <div className="px-5 pb-5">
          {error ? (
            <p
              role="alert"
              className="mb-3 rounded-lg bg-destructive/5 p-3 text-sm text-destructive"
            >
              {error}
            </p>
          ) : null}
          {flow ? (
            <ProviderAccountSwitchOverlay
              embedded
              environmentLabel={props.environmentLabel}
              state={flow}
              provider={props.provider}
              cancelling={busy}
              submittingCode={busy}
              onCancel={() => void actOnFlow("cancel")}
              onDismiss={props.onClose}
              onOpenAuthLink={() => void actOnFlow("open")}
              onRetry={retry}
              onSubmitAuthCode={(code) => actOnFlow("code", code)}
            />
          ) : (
            <div className="space-y-4 py-4">
              <p role="status" className="text-sm text-muted-foreground">
                {busy ? "Opening provider sign-in…" : "Sign-in did not start."}
              </p>
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={props.onClose}>
                  Close
                </Button>
                {!busy ? <Button onClick={retry}>Try again</Button> : null}
              </div>
            </div>
          )}
        </div>
      </DialogPopup>
    </Dialog>
  );
}

function failureMessage(result: Parameters<typeof squashAtomCommandFailure>[0]): string {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : "Something went wrong. Try again.";
}
