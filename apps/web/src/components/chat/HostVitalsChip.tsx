import { StorageCleanupPopover } from "./StorageCleanupPopover";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  BatteryChargingIcon,
  BatteryFullIcon,
  BatteryLowIcon,
  BatteryMediumIcon,
} from "lucide-react";
import { memo } from "react";

import { isRemoteDeviceEnvironment } from "~/lib/remoteDevice";
import { cn } from "~/lib/utils";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  batterySeverity,
  describeBattery,
  storageSeverity,
  type VitalSeverity,
} from "./HostVitalsChip.logic";

/** A read-only reading drawn on the same outlined surface as `ToolbarControl`. */
const TOOLBAR_STATUS_CLASS =
  "h-7 gap-1.5 rounded-[10px] border border-[var(--line)] px-2.5 [&_svg]:shrink-0";

const SEVERITY_CLASS: Record<VitalSeverity, string> = {
  normal: "text-muted-foreground",
  warning: "text-amber-600 dark:text-amber-400",
  critical: "font-medium text-destructive",
};

/**
 * Free disk and storage actions for the machine a thread runs on. Battery
 * status is shown when viewing a remote machine that has a battery.
 */
export const HostVitalsChip = memo(function HostVitalsChip(props: {
  readonly environmentId: EnvironmentId;
  /** Extra classes for the chip, so a header can hide or size it. */
  readonly className?: string | undefined;
}) {
  const { environmentId, className } = props;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const showBattery = isRemoteDeviceEnvironment({
    activeEnvironmentId: environmentId,
    primaryEnvironmentId,
    isDesktopApp: window.desktopBridge !== undefined,
  });
  const { data } = useEnvironmentQuery(serverEnvironment.hostVitals({ environmentId, input: {} }));
  if (data === null) return null;

  const { storage } = data;
  const battery = showBattery ? data.battery : null;
  if (battery === null && storage === null) return null;

  const BatteryIcon = battery
    ? battery.pluggedIn
      ? BatteryChargingIcon
      : battery.percent < 20
        ? BatteryLowIcon
        : battery.percent < 60
          ? BatteryMediumIcon
          : BatteryFullIcon
    : null;

  return (
    <div
      role="group"
      aria-label="Host status"
      className={cn(
        "inline-flex shrink-0 items-center gap-2 text-xs tabular-nums",
        "@3xl/header-actions:gap-3",
        className,
      )}
    >
      {battery && BatteryIcon ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                className={cn(
                  "inline-flex items-center gap-1",
                  TOOLBAR_STATUS_CLASS,
                  SEVERITY_CLASS[batterySeverity(battery)],
                )}
              />
            }
          >
            <BatteryIcon className="size-3.5" aria-hidden />
            <span aria-hidden="true">{battery.percent}%</span>
            <span className="sr-only">Battery: {describeBattery(battery)}</span>
          </TooltipTrigger>
          <TooltipPopup side="bottom">Battery: {describeBattery(battery)}</TooltipPopup>
        </Tooltip>
      ) : null}
      {storage ? (
        <StorageCleanupPopover
          key={environmentId}
          environmentId={environmentId}
          storage={storage}
          className={SEVERITY_CLASS[storageSeverity(storage)]}
        />
      ) : null}
    </div>
  );
});
