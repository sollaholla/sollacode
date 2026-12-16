"use client";

import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { LoaderCircleIcon, MonitorSmartphoneIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { environmentCatalog } from "~/connection/catalog";
import { isRemoteDeviceEnvironment } from "~/lib/remoteDevice";
import { cn } from "~/lib/utils";
import { useEnvironment, usePrimaryEnvironmentId } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";

import { ToolbarControl } from "../ui/toolbar-control";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { RemoteControlViewerDialog } from "./RemoteControlViewerDialog";

export function remoteConnectionHeaderAction(input: {
  readonly activeEnvironmentId: EnvironmentId;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly connectionPhase: string | null;
  /** True when this client IS the desktop app — i.e. the machine itself. */
  readonly isDesktopApp: boolean;
}): "hidden" | "connect-control" | "open-control" {
  // The one case remote control makes no sense is controlling the machine you
  // are sitting at; see `isRemoteDeviceEnvironment`.
  if (!isRemoteDeviceEnvironment(input)) return "hidden";
  return input.connectionPhase === "connected" ? "open-control" : "connect-control";
}

export interface RemoteConnectionHeaderActionHandle {
  readonly label: string;
  readonly isConnecting: boolean;
  readonly trigger: () => void;
}

export function RemoteConnectionControl(props: {
  readonly activeEnvironmentId: EnvironmentId;
  /** Extra classes for the trigger, so a header can size it to its neighbours. */
  readonly className?: string | undefined;
  /** Optional registration so a narrow mobile overflow menu can invoke remote control. */
  readonly onActionChange?:
    | ((action: RemoteConnectionHeaderActionHandle | null) => void)
    | undefined;
}) {
  const { activeEnvironmentId, onActionChange } = props;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environment = useEnvironment(activeEnvironmentId);
  const retryEnvironment = useAtomCommand(environmentCatalog.retryNow, {
    label: "connect remote-control host",
    reportFailure: false,
  });
  const [viewerOpen, setViewerOpen] = useState(false);
  const [pendingEnvironmentId, setPendingEnvironmentId] = useState<EnvironmentId | null>(null);
  const action = remoteConnectionHeaderAction({
    activeEnvironmentId,
    primaryEnvironmentId,
    connectionPhase: environment?.connection.phase ?? null,
    isDesktopApp: window.desktopBridge !== undefined,
  });
  const isConnecting = pendingEnvironmentId === activeEnvironmentId;
  const label = action === "open-control" ? "Remote control" : "Connect and control";

  useEffect(() => {
    setViewerOpen(false);
    setPendingEnvironmentId(null);
  }, [activeEnvironmentId]);

  useEffect(() => {
    if (
      pendingEnvironmentId === activeEnvironmentId &&
      environment?.connection.phase === "connected"
    ) {
      setPendingEnvironmentId(null);
      setViewerOpen(true);
    }
  }, [activeEnvironmentId, environment?.connection.phase, pendingEnvironmentId]);

  const connectAndOpen = useCallback(async () => {
    if (!environment) return;
    if (action === "open-control") {
      setViewerOpen(true);
      return;
    }

    setPendingEnvironmentId(activeEnvironmentId);
    if (
      environment.connection.phase === "connecting" ||
      environment.connection.phase === "reconnecting"
    ) {
      return;
    }

    const result = await retryEnvironment(activeEnvironmentId);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;

    setPendingEnvironmentId(null);
    const failure = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: `Could not connect to ${environment.label}`,
        description:
          failure instanceof Error && failure.message.trim()
            ? failure.message
            : "The remote host could not be reached.",
      }),
    );
  }, [action, activeEnvironmentId, environment, retryEnvironment]);

  useEffect(() => {
    if (!onActionChange) return;
    if (action === "hidden" || !environment) {
      onActionChange(null);
      return () => onActionChange(null);
    }
    onActionChange({
      label: isConnecting ? `Connecting to ${environment.label}` : label,
      isConnecting,
      trigger: () => {
        void connectAndOpen();
      },
    });
    return () => onActionChange(null);
  }, [action, connectAndOpen, environment, isConnecting, label, onActionChange]);

  if (action === "hidden" || !environment) return null;

  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <ToolbarControl
              // Square like the panel toggle beside it until its label shows (`5xl`).
              className={cn(
                "@max-5xl/header-actions:w-7 @max-5xl/header-actions:px-0 max-sm:w-9",
                props.className,
              )}
              aria-label={label}
              disabled={isConnecting}
              onClick={() => void connectAndOpen()}
            />
          }
        >
          {isConnecting ? (
            <LoaderCircleIcon className="size-3.5 animate-spin text-foreground opacity-100" />
          ) : (
            <MonitorSmartphoneIcon className="size-3.5 text-foreground opacity-100" />
          )}
          {/* One step after the other header labels: this one names a computer
              and is the widest, so it waits until the title has room. */}
          <span className="sr-only @5xl/header-actions:not-sr-only @5xl/header-actions:ml-0.5">
            {isConnecting ? `Connecting to ${environment.label}` : label}
          </span>
        </TooltipTrigger>
        <TooltipPopup side="top">
          {isConnecting ? `Connecting to ${environment.label}…` : label}
        </TooltipPopup>
      </Tooltip>

      {viewerOpen ? (
        <RemoteControlViewerDialog
          environmentId={activeEnvironmentId}
          environmentLabel={environment.label}
          open
          onOpenChange={setViewerOpen}
        />
      ) : null}
    </>
  );
}
