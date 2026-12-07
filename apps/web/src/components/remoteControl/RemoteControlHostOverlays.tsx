"use client";

import type { RemoteControlSession } from "@t3tools/contracts";
import { MonitorUpIcon, ShieldCheckIcon } from "lucide-react";

import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Spinner } from "../ui/spinner";

export interface PendingApproval {
  readonly connectionId: string;
  readonly requestId: string;
  readonly session: RemoteControlSession;
}

export interface ActiveShare {
  readonly connectionId: string;
  readonly session: RemoteControlSession;
}

interface RemoteControlHostOverlaysProps {
  readonly active: ActiveShare | null;
  readonly pending: PendingApproval | null;
  readonly isResponding: boolean;
  readonly rememberDevice: boolean;
  readonly captureError: string | null;
  readonly onStopSharing: () => void;
  readonly onRememberDeviceChange: (remember: boolean) => void;
  readonly onAnswerRequest: (decision: "approve" | "decline", access?: "view" | "control") => void;
  readonly onDismissCaptureError: () => void;
}

/**
 * Host-side UI chrome for remote control: active-session status pill,
 * incoming consent modal, and permission/capture attention dialog.
 */
export function RemoteControlHostOverlays({
  active,
  pending,
  isResponding,
  rememberDevice,
  captureError,
  onStopSharing,
  onRememberDeviceChange,
  onAnswerRequest,
  onDismissCaptureError,
}: RemoteControlHostOverlaysProps) {
  return (
    <>
      {active ? (
        // Bottom-right, not top-center: parked over the titlebar it sat on top
        // of every header's actions. The corners are spoken for elsewhere —
        // toasts top-right, sidebar bottom-left, composer bottom-center — so
        // this is the one spot with nothing interactive underneath.
        <div className="fixed bottom-3 right-3 z-[70] flex items-center gap-2 rounded-full border border-success/35 bg-background/95 px-3 py-1.5 text-xs shadow-lg backdrop-blur">
          <span className="size-2 rounded-full bg-success" aria-hidden />
          <span className="font-medium">
            {active.session.grantedCapabilities.some(
              (capability) => capability === "pointer" || capability === "keyboard",
            )
              ? `Controlled by ${active.session.requester.label}`
              : `Screen shared with ${active.session.requester.label}`}
          </span>
          <Button size="xs" variant="outline" onClick={onStopSharing}>
            Stop
          </Button>
        </div>
      ) : null}

      {/*
        Dismissible on purpose. This dialog used to have no close button and no
        onOpenChange, so Escape and an outside click did nothing: if the asking
        device vanished without ending its session, the modal stayed up forever
        and took the whole app with it. Dismissing DECLINES - it never approves
        - so the consent this prompt exists to obtain is unchanged; the only
        thing removed is the owner's inability to say no.
      */}
      <Dialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open && !isResponding) onAnswerRequest("decline");
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <MonitorUpIcon className="size-5" />
              {pending?.session.requestedCapabilities.some(
                (capability) => capability === "pointer" || capability === "keyboard",
              )
                ? "Allow remote control?"
                : "Share this screen?"}
            </DialogTitle>
            <DialogDescription>
              {pending?.session.requester.label ?? "A connected device"} wants to view and control
              this computer through your existing trusted Solla Code connection.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex gap-3 rounded-lg border bg-muted/30 p-3 text-sm">
              <ShieldCheckIcon className="mt-0.5 size-5 shrink-0 text-success-foreground" />
              <div className="space-y-1">
                <p className="font-medium">You choose the access level</p>
                <p className="text-muted-foreground">
                  View only shares the primary display. Allow control also enables pointer and
                  keyboard input. You can stop the session from this computer at any time.
                </p>
              </div>
            </div>
            <label className="mt-3 flex cursor-pointer items-start gap-3 rounded-lg border border-border/70 px-3 py-2.5">
              <Checkbox
                className="mt-0.5"
                checked={rememberDevice}
                disabled={isResponding}
                onCheckedChange={(checked) => onRememberDeviceChange(checked === true)}
              />
              <span className="min-w-0">
                <span className="block text-sm font-medium">Remember for this device</span>
                <span className="block text-xs leading-relaxed text-muted-foreground">
                  Future requests for the access level you approve will start automatically.
                  Additional permissions or pairing the device again requires approval.
                </span>
              </span>
            </label>
          </DialogPanel>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={isResponding}
              onClick={() => onAnswerRequest("decline")}
            >
              Decline
            </Button>
            <Button
              variant="outline"
              disabled={isResponding}
              onClick={() => onAnswerRequest("approve", "view")}
            >
              View only
            </Button>
            <Button disabled={isResponding} onClick={() => onAnswerRequest("approve", "control")}>
              {isResponding ? <Spinner className="size-4" /> : null}
              Allow control
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={captureError !== null}
        onOpenChange={(open) => !open && onDismissCaptureError()}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>Screen sharing needs attention</DialogTitle>
            <DialogDescription>{captureError}</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <p className="text-sm text-muted-foreground">
              On macOS, open System Settings → Privacy &amp; Security → Screen Recording, enable
              Solla Code, and also enable Accessibility for keyboard and pointer control. Then
              completely quit and reopen it.
            </p>
          </DialogPanel>
          <DialogFooter>
            <Button onClick={onDismissCaptureError}>Got it</Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
