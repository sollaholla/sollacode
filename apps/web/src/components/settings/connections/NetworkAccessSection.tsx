import { QrCodeIcon } from "lucide-react";
import { type ReactNode, memo, useState } from "react";
import type { AdvertisedEndpoint, DesktopServerExposureState } from "@t3tools/contracts";
import { useCopyToClipboard } from "../../../hooks/useCopyToClipboard";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../ui/alert-dialog";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Input } from "../../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../../ui/popover";
import { QRCodeSvg } from "../../ui/qr-code";
import { Spinner } from "../../ui/spinner";
import { toastManager } from "../../ui/toast";
import { confirmSensitiveReveal, RedactedSensitiveText } from "../RedactedSensitiveText";
import {
  endpointRowClassName,
  isTailscaleHttpsEndpoint,
  resolveVerifiedTailscaleWebEndpoint,
  type AccessSectionPresentation,
} from "./connectionHelpers";

export function TailscaleHttpsQrPanel({
  endpointUrl,
  onCopy,
  copied = false,
}: {
  endpointUrl: string;
  onCopy: () => void;
  copied?: boolean;
}) {
  return (
    <div className="w-64 space-y-3 p-3" aria-label="Tailscale HTTPS phone access">
      <div className="flex justify-center rounded-xl border border-border/60 bg-white p-3">
        <QRCodeSvg
          value={endpointUrl}
          size={148}
          level="M"
          marginSize={2}
          title="Solla Code private Tailscale HTTPS endpoint"
        />
      </div>
      <div>
        <h4 className="font-medium text-foreground text-xs">Open Solla Code on your phone</h4>
        <p className="mt-1 text-caption leading-4 text-muted-foreground">
          Your phone must be on the same tailnet. Existing pairing authorization is still required.
        </p>
      </div>
      <p className="break-all rounded-md bg-muted/55 px-2 py-1.5 font-mono text-micro text-foreground/80">
        {endpointUrl}
      </p>
      <div className="flex gap-2">
        <Button size="xs" variant="outline" onClick={onCopy} aria-label="Copy Tailscale HTTPS URL">
          {copied ? "Copied" : "Copy URL"}
        </Button>
        <Button
          size="xs"
          variant="outline"
          render={
            <a
              href={endpointUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Open Tailscale HTTPS URL"
            />
          }
        >
          Open
        </Button>
      </div>
    </div>
  );
}

function TailscaleHttpsQrControl({ endpoint }: { endpoint: AdvertisedEndpoint }) {
  const endpointUrl = resolveVerifiedTailscaleWebEndpoint(endpoint);
  const [open, setOpen] = useState(false);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: "Tailscale HTTPS URL",
    onCopy: () => {
      toastManager.add({
        type: "success",
        title: "Tailscale HTTPS URL copied",
      });
    },
    onError: (error) => {
      toastManager.add({
        type: "error",
        title: "Could not copy Tailscale HTTPS URL",
        description: error.message,
      });
    },
  });
  if (endpointUrl === null) return null;

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          setOpen(false);
          return;
        }
        void confirmSensitiveReveal(
          "Reveal this private network address and QR code? Make sure nobody else can see your screen.",
        ).then((confirmed) => {
          if (confirmed) setOpen(true);
        });
      }}
    >
      <PopoverTrigger
        render={
          <Button size="icon-xs" variant="outline" aria-label="Show Tailscale HTTPS QR code" />
        }
      >
        <QrCodeIcon aria-hidden className="size-3.5" />
      </PopoverTrigger>
      <PopoverPopup side="top" align="end" className="w-max p-0">
        <TailscaleHttpsQrPanel
          endpointUrl={endpointUrl}
          onCopy={() => copyToClipboard(endpointUrl, undefined)}
          copied={isCopied}
        />
      </PopoverPopup>
    </Popover>
  );
}

type AdvertisedEndpointListRowProps = {
  endpoint: AdvertisedEndpoint;
  isDefault: boolean;
  presentation?: AccessSectionPresentation;
  onSetDefault: (endpoint: AdvertisedEndpoint) => void;
  onSetupTailscaleServe: (endpoint: AdvertisedEndpoint) => void;
  onDisableTailscaleServe: (endpoint: AdvertisedEndpoint) => void;
  isUpdatingTailscaleServe: boolean;
};

export const AdvertisedEndpointListRow = memo(function AdvertisedEndpointListRow({
  endpoint,
  isDefault,
  presentation = "current",
  onSetDefault,
  onSetupTailscaleServe,
  onDisableTailscaleServe,
  isUpdatingTailscaleServe,
}: AdvertisedEndpointListRowProps) {
  const isAvailable = endpoint.status === "available";
  const needsTailscaleSetup = isTailscaleHttpsEndpoint(endpoint) && endpoint.status !== "available";
  const canDisableTailscaleServe =
    isTailscaleHttpsEndpoint(endpoint) && endpoint.status === "available";
  const shouldShowEndpointUrl = !needsTailscaleSetup;
  const isEndpointRail = presentation === "endpoint-rail";
  return (
    <div className={endpointRowClassName(presentation, isAvailable)}>
      {isEndpointRail && isDefault ? (
        <span className="absolute inset-y-2 left-0 w-1 rounded-r-full bg-primary" aria-hidden />
      ) : null}
      <div className="flex min-h-6 min-w-0 flex-col gap-2 sm:-my-0.5 sm:flex-row sm:items-center">
        <div className="flex min-w-0 items-baseline gap-3">
          <h3 className="shrink-0 text-body leading-5 font-medium text-foreground">
            {endpoint.label}
          </h3>
          {shouldShowEndpointUrl ? (
            <RedactedSensitiveText
              value={endpoint.httpBaseUrl}
              ariaLabel="Toggle endpoint address visibility"
              revealTooltip="Click to reveal endpoint"
              hideTooltip="Click to hide endpoint"
              className="max-w-full truncate font-sans text-xs leading-5"
            />
          ) : null}
          {!isAvailable ? (
            <span className="shrink-0 rounded-md border border-border/70 px-1 py-0.5 text-micro text-muted-foreground">
              Setup required
            </span>
          ) : null}
        </div>
        <div className="ml-auto flex min-h-6 shrink-0 items-center justify-end gap-2">
          {isDefault ? (
            <span className="rounded-md border border-primary/30 bg-primary/10 px-1 py-0.5 text-micro text-primary">
              Default
            </span>
          ) : null}
          {needsTailscaleSetup ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() => onSetupTailscaleServe(endpoint)}
              disabled={isUpdatingTailscaleServe}
            >
              {isUpdatingTailscaleServe ? "Restarting…" : "Setup"}
            </Button>
          ) : null}
          {canDisableTailscaleServe ? (
            <>
              <TailscaleHttpsQrControl endpoint={endpoint} />
              <Button
                size="xs"
                variant="destructive-outline"
                onClick={() => onDisableTailscaleServe(endpoint)}
                disabled={isUpdatingTailscaleServe}
              >
                {isUpdatingTailscaleServe ? "Restarting…" : "Disable"}
              </Button>
            </>
          ) : null}
          {!needsTailscaleSetup && !isDefault ? (
            <Button size="xs" variant="outline" onClick={() => onSetDefault(endpoint)}>
              Set as default
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
});

export function NetworkAccessFallbackDescription(props: {
  readonly endpointUrl?: string | null | undefined;
  readonly advertisedHost?: string | null | undefined;
}) {
  if (props.endpointUrl) {
    return (
      <span className="inline-flex min-w-0 max-w-full items-baseline gap-1">
        <span className="shrink-0">Reachable at</span>
        <RedactedSensitiveText
          value={props.endpointUrl}
          ariaLabel="Toggle network address visibility"
          revealTooltip="Click to reveal network address"
          hideTooltip="Click to hide network address"
          className="max-w-full truncate font-sans text-xs leading-normal"
        />
      </span>
    );
  }
  if (props.advertisedHost) {
    return (
      <span className="inline-flex min-w-0 max-w-full flex-wrap items-baseline gap-1">
        <span className="shrink-0">Exposed on all interfaces. Pairing links use</span>
        <RedactedSensitiveText
          value={props.advertisedHost}
          ariaLabel="Toggle advertised host visibility"
          revealTooltip="Click to reveal advertised host"
          hideTooltip="Click to hide advertised host"
          className="max-w-full truncate font-sans text-xs leading-normal"
        />
      </span>
    );
  }
  return "Exposed on all interfaces.";
}

export function NetworkAccessDescription({
  endpoint,
  hiddenEndpointCount,
  expanded,
  onToggleExpanded,
  fallback,
}: {
  endpoint: AdvertisedEndpoint | null;
  hiddenEndpointCount: number;
  expanded: boolean;
  onToggleExpanded: () => void;
  fallback: ReactNode;
}) {
  if (!endpoint) {
    return fallback;
  }

  return (
    <span className="inline-flex min-w-0 max-w-full items-baseline gap-1">
      <span className="shrink-0">Reachable at</span>
      <RedactedSensitiveText
        value={endpoint.httpBaseUrl}
        ariaLabel="Toggle network address visibility"
        revealTooltip="Click to reveal network address"
        hideTooltip="Click to hide network address"
        className="max-w-full truncate font-sans text-xs leading-normal"
      />
      {hiddenEndpointCount > 0 ? (
        <button
          type="button"
          className="shrink-0 border-b border-dotted border-muted-foreground/60 text-xs font-medium text-muted-foreground underline-offset-4 hover:border-foreground hover:text-foreground"
          onClick={onToggleExpanded}
          aria-expanded={expanded}
        >
          {expanded ? "Hide" : `+${hiddenEndpointCount}`}
        </button>
      ) : null}
    </span>
  );
}

export interface DesktopExposureDialogsProps {
  readonly isDesktopServerExposureDialogOpen: boolean;
  readonly isUpdatingDesktopServerExposure: boolean;
  readonly pendingDesktopServerExposureMode: DesktopServerExposureState["mode"] | null;
  readonly onDesktopServerExposureDialogOpenChange: (open: boolean) => void;
  readonly onDesktopServerExposureDialogOpenChangeComplete: (open: boolean) => void;
  readonly onConfirmDesktopServerExposureChange: () => void;
  readonly disableTailscaleServeDialogOpen: boolean;
  readonly isUpdatingTailscaleServe: boolean;
  readonly onDisableTailscaleServeDialogOpenChange: (open: boolean) => void;
  readonly onConfirmTailscaleServeDisable: () => void;
  readonly isTailscaleServeSetupDialogOpen: boolean;
  readonly onTailscaleServeSetupDialogOpenChange: (open: boolean) => void;
  readonly tailscaleServePortInput: string;
  readonly onTailscaleServePortInputChange: (value: string) => void;
  readonly isTailscaleServePortValid: boolean;
  readonly pendingTailscaleServeBaseUrl: string | null;
  readonly onConfirmTailscaleServeSetup: () => void;
}

export function DesktopExposureDialogs({
  isDesktopServerExposureDialogOpen,
  isUpdatingDesktopServerExposure,
  pendingDesktopServerExposureMode,
  onDesktopServerExposureDialogOpenChange,
  onDesktopServerExposureDialogOpenChangeComplete,
  onConfirmDesktopServerExposureChange,
  disableTailscaleServeDialogOpen,
  isUpdatingTailscaleServe,
  onDisableTailscaleServeDialogOpenChange,
  onConfirmTailscaleServeDisable,
  isTailscaleServeSetupDialogOpen,
  onTailscaleServeSetupDialogOpenChange,
  tailscaleServePortInput,
  onTailscaleServePortInputChange,
  isTailscaleServePortValid,
  pendingTailscaleServeBaseUrl,
  onConfirmTailscaleServeSetup,
}: DesktopExposureDialogsProps) {
  return (
    <>
      <AlertDialog
        open={isDesktopServerExposureDialogOpen}
        onOpenChange={onDesktopServerExposureDialogOpenChange}
        onOpenChangeComplete={onDesktopServerExposureDialogOpenChangeComplete}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pendingDesktopServerExposureMode === "network-accessible"
                ? "Enable network access?"
                : "Disable network access?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingDesktopServerExposureMode === "network-accessible"
                ? "Solla Code will restart to expose this environment over the network."
                : "Solla Code will restart and limit this environment back to this machine."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              disabled={isUpdatingDesktopServerExposure}
              render={<Button variant="outline" disabled={isUpdatingDesktopServerExposure} />}
            >
              Cancel
            </AlertDialogClose>
            <Button
              variant={
                pendingDesktopServerExposureMode === "local-only" ? "destructive" : "default"
              }
              onClick={onConfirmDesktopServerExposureChange}
              disabled={
                pendingDesktopServerExposureMode === null || isUpdatingDesktopServerExposure
              }
            >
              {isUpdatingDesktopServerExposure ? (
                <>
                  <Spinner className="size-3.5" />
                  Restarting…
                </>
              ) : pendingDesktopServerExposureMode === "network-accessible" ? (
                "Restart and enable"
              ) : (
                "Restart and disable"
              )}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
      <AlertDialog
        open={disableTailscaleServeDialogOpen}
        onOpenChange={onDisableTailscaleServeDialogOpenChange}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>Disable Tailscale HTTPS?</AlertDialogTitle>
            <AlertDialogDescription>
              Solla Code will restart the local backend without Tailscale Serve.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              disabled={isUpdatingTailscaleServe}
              render={<Button variant="outline" disabled={isUpdatingTailscaleServe} />}
            >
              Cancel
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={onConfirmTailscaleServeDisable}
              disabled={isUpdatingTailscaleServe}
            >
              {isUpdatingTailscaleServe ? (
                <>
                  <Spinner className="size-3.5" />
                  Restarting…
                </>
              ) : (
                "Restart and disable"
              )}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
      <Dialog
        open={isTailscaleServeSetupDialogOpen}
        onOpenChange={onTailscaleServeSetupDialogOpenChange}
      >
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>Set up Tailscale HTTPS?</DialogTitle>
            <DialogDescription>
              Solla Code will request private Tailscale Serve access and restart the local backend.
              If your tailnet has not approved HTTPS certificates yet, you will get a link to
              approve them. Funnel stays disabled.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="space-y-4">
            <label className="block">
              <span className="text-body font-medium text-foreground">HTTPS port</span>
              <Input
                className="mt-2"
                type="number"
                inputMode="numeric"
                min={1}
                max={65_535}
                step={1}
                value={tailscaleServePortInput}
                onChange={(event) => onTailscaleServePortInputChange(event.target.value)}
                disabled={isUpdatingTailscaleServe}
              />
            </label>
            {!isTailscaleServePortValid ? (
              <p className="mt-2 text-xs text-destructive">Enter a port from 1 to 65535.</p>
            ) : null}
            <div className="rounded-md border border-border/70 bg-muted/20 px-3 py-2">
              <p className="text-xs font-medium text-muted-foreground">HTTPS endpoint</p>
              <div className="mt-1 min-w-0">
                {pendingTailscaleServeBaseUrl ? (
                  <RedactedSensitiveText
                    value={pendingTailscaleServeBaseUrl}
                    ariaLabel="Pending Tailscale HTTPS endpoint"
                    revealTooltip="Click to reveal Tailscale HTTPS endpoint"
                    hideTooltip="Click to hide Tailscale HTTPS endpoint"
                    confirmationMessage="Reveal this Tailscale HTTPS address? Make sure nobody else can see your screen."
                    className="max-w-full truncate text-sm text-foreground"
                  />
                ) : (
                  <p className="truncate text-sm text-muted-foreground">
                    Pending MagicDNS endpoint
                  </p>
                )}
              </div>
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose
              disabled={isUpdatingTailscaleServe}
              render={<Button variant="outline" disabled={isUpdatingTailscaleServe} />}
            >
              Cancel
            </DialogClose>
            <Button
              onClick={onConfirmTailscaleServeSetup}
              disabled={isUpdatingTailscaleServe || !isTailscaleServePortValid}
            >
              {isUpdatingTailscaleServe ? (
                <>
                  <Spinner className="size-3.5" />
                  Restarting…
                </>
              ) : (
                "Enable"
              )}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
