import { StorageCleanupPopover } from "./StorageCleanupPopover";
import type { EnvironmentId } from "@t3tools/contracts";
import { redactSensitiveTextInline } from "@t3tools/shared/sensitiveTextRedaction";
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

const COMPACT_TOOLBAR_STATUS_CLASS =
  "h-7 gap-1.5 rounded-[10px] border border-[var(--line)] px-2.5 max-md:h-6.5 max-md:gap-1 max-md:rounded-md max-md:px-1.5 max-md:text-caption [&_svg]:shrink-0";

const SEVERITY_CLASS: Record<VitalSeverity, string> = {
  normal: "text-muted-foreground",
  warning: "text-amber-700 dark:text-amber-400",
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
  /** Keep compact mobile proportions without inflating the trigger layout box. */
  readonly compact?: boolean | undefined;
  /** Optional host label prefix when multiple environments are shown together. */
  readonly hostLabel?: string | undefined;
  /** Horizontal alignment of the storage cleanup popover relative to its trigger. */
  readonly popoverAlign?: "start" | "center" | "end" | undefined;
}) {
  const { environmentId, className, compact = false, hostLabel, popoverAlign } = props;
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

  const safeHostLabel = hostLabel ? redactSensitiveTextInline(hostLabel) : undefined;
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
      data-slot="host-vitals-chip"
      data-environment-id={environmentId}
      aria-label={safeHostLabel ? `Host status for ${safeHostLabel}` : "Host status"}
      className={cn(
        "inline-flex shrink-0 items-center text-xs tabular-nums",
        compact ? "gap-1 md:gap-2" : "gap-2 @3xl/header-actions:gap-3",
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
                  compact ? COMPACT_TOOLBAR_STATUS_CLASS : TOOLBAR_STATUS_CLASS,
                  SEVERITY_CLASS[batterySeverity(battery)],
                )}
              />
            }
          >
            <BatteryIcon className={compact ? "size-3 md:size-3.5" : "size-3.5"} aria-hidden />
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
          compact={compact}
          hostLabel={safeHostLabel}
          popoverAlign={popoverAlign}
          className={SEVERITY_CLASS[storageSeverity(storage)]}
        />
      ) : null}
    </div>
  );
});
