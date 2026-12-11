import { notificationDisplayText } from "@t3tools/client-runtime/state/thread-notifications";
import {
  PROVIDER_DISPLAY_NAMES,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  providerCanSwitchAccount,
  providerNeedsAccountRepair,
  type RequestProviderAccountAction,
} from "./providerAccountActions";
import { Button } from "../ui/button";
import { useEffect, type ReactNode } from "react";
import { ProviderApiKeyAccountDialog } from "../settings/ProviderApiKeyAccounts";
import { Dialog, DialogDescription, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import { ProviderAccountSwitchConfirmation } from "./ProviderAccountSwitchConfirmation";
import type { PendingProviderAccountAction } from "./useChatProviderAccountSwitch";

export function ProviderAccountActionDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string | null;
  readonly pending: PendingProviderAccountAction | null;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly authenticationPaused?: boolean;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
  readonly renderClaudeAccounts: (provider: ServerProvider, close: () => void) => ReactNode;
}) {
  const { pending, onClose } = props;
  const provider = pending
    ? props.providers.find((entry) => entry.instanceId === pending.instanceId)
    : undefined;
  useEffect(() => {
    if (pending && !provider) {
      onClose();
    }
  }, [onClose, pending, provider]);
  if (!pending || !provider) return null;
  const host = props.environmentLabel
    ? notificationDisplayText(props.environmentLabel)
    : "this environment";
  const providerName = PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver;

  switch (pending.surface) {
    case "claude":
      return (
        <Dialog open onOpenChange={(open) => !open && onClose()}>
          <DialogPopup showCloseButton={false} className="max-h-[90dvh] max-w-sm overflow-hidden">
            <DialogHeader className="sr-only">
              <DialogTitle>Switch Claude account</DialogTitle>
              <DialogDescription>Choose an account on {host}.</DialogDescription>
            </DialogHeader>
            <div className="max-h-[90dvh] overflow-y-auto p-5">
              {props.renderClaudeAccounts(provider, onClose)}
            </div>
          </DialogPopup>
        </Dialog>
      );
    case "api-keys":
      return (
        <ProviderApiKeyAccountDialog
          environmentId={props.environmentId}
          environmentLabel={host}
          instanceId={provider.instanceId}
          displayName={provider.displayName ?? providerName}
          onClose={onClose}
        />
      );
    case "confirmation":
      return (
        <ProviderAccountSwitchConfirmation
          open
          mode={providerNeedsAccountRepair(provider) ? "repair" : "switch"}
          environmentLabel={props.environmentLabel}
          displayName={provider.displayName ?? providerName}
          providerName={providerName}
          authenticationPaused={props.authenticationPaused === true}
          onClose={onClose}
          onConfirm={props.onConfirm}
        />
      );
  }
}

export function ProviderAccountRecoveryButton(props: {
  readonly instanceId: ProviderInstanceId | null;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly onRequest: RequestProviderAccountAction;
}) {
  const { instanceId } = props;
  const provider = props.providers.find((entry) => entry.instanceId === instanceId);
  if (!provider || !providerCanSwitchAccount(provider)) return null;
  return (
    <Button
      size="xs"
      disabled={instanceId === null}
      onClick={() => {
        if (instanceId !== null) props.onRequest(instanceId, "choose");
      }}
    >
      {provider?.driver === "claudeAgent"
        ? "Choose account"
        : provider?.driver === "deepcode"
          ? "Switch account"
          : providerNeedsAccountRepair(provider)
            ? "Repair sign-in"
            : "Sign in"}
    </Button>
  );
}
