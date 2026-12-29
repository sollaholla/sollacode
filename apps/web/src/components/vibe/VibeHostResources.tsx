import {
  isVibeReviewThreadId,
  NonNegativeInt,
  VIBE_MAX_HOST_RESOURCE_CAPACITY,
  VIBE_MAX_HOST_RESOURCES,
  VIBE_PERCENTAGE_RESOURCE_BUDGET_CAP,
  type EnvironmentId,
  type ProjectId,
  type VibeDeviceHardwareSummary,
  type VibeHostResourceConfig,
  type VibeHostResourceMode,
  type VibeHostResourcePresetId,
  type VibeHostResourceState,
  type VibeItemId,
  type VibeItemPriority,
  type VibeResourceEstimate,
  type VibeResourceLeaseEntry,
  type VibeResourceLeaseId,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  VIBE_DEVICE_RESOURCE_PRESETS,
  formatVibeResourceAmount,
  inferVibeHostResourcePresetId,
  normalizeVibeHostResources,
  vibeHostResourceBudgetCap,
  vibeHostResourceEffectiveMode,
  vibeHostResourceKey,
  vibeHostResourceUnit,
} from "@t3tools/shared/vibe";
import {
  CheckIcon,
  CpuIcon,
  HardDriveIcon,
  LayersIcon,
  MemoryStickIcon,
  PlusIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";

import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useAtomCommand } from "../../state/use-atom-command";
import { cn } from "../../lib/utils";
import { SECTION_LABEL_CLASS } from "../../lib/typeScale";
import { vibeEnvironment } from "../../state/vibe";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { toastManager } from "../ui/toast";
import { usePendingActionGuard } from "./usePendingActionGuard";
import { VibeBlockerBadge } from "./VibeBlockerTag";
import { VibePriorityAllocationBadge } from "./VibePriorityAllocation";
import {
  VIBE_COMPACT_INPUT_CLASS,
  VIBE_COMPACT_INPUT_INNER_CLASS,
  VIBE_FIELD_ERROR_CLASS,
  VIBE_FIELD_HELPER_CLASS,
  VIBE_FIELD_LABEL_CLASS,
  VIBE_NUMERIC_INPUT_CLASS,
  VIBE_NUMERIC_INPUT_INNER_CLASS,
} from "./vibeFieldStyles";

function describeCommandFailure(result: { readonly cause?: unknown }, fallback: string): string {
  const squashed =
    result.cause !== undefined
      ? squashAtomCommandFailure(result as Parameters<typeof squashAtomCommandFailure>[0])
      : undefined;
  if (
    squashed &&
    typeof squashed === "object" &&
    "detail" in squashed &&
    typeof squashed.detail === "string" &&
    squashed.detail.trim().length > 0
  ) {
    return squashed.detail.trim();
  }
  if (squashed instanceof Error && squashed.message.trim().length > 0) {
    return squashed.message.trim();
  }
  if (typeof squashed === "string" && squashed.trim().length > 0) {
    return squashed.trim();
  }
  return fallback;
}

function parseCapacityDraft(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (parsed < 1 || parsed > VIBE_MAX_HOST_RESOURCE_CAPACITY) return null;
  return parsed;
}

function parseEstimateDraft(raw: string, max: number): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (parsed < 1 || parsed > max) return null;
  return parsed;
}

function formatDeviceHardwareLine(hardware: VibeDeviceHardwareSummary | null | undefined): string {
  if (!hardware) {
    return "Target device hardware details are unavailable — choose conservative peak estimates.";
  }
  const parts: Array<string> = [];
  if (hardware.cpuModel && hardware.cpuCores) {
    parts.push(`${hardware.cpuModel} (${hardware.cpuCores} cores)`);
  } else if (hardware.cpuCores) {
    parts.push(`${hardware.cpuCores} CPU cores`);
  }
  if (hardware.memoryGiB != null) {
    parts.push(`${hardware.memoryGiB} GiB RAM`);
  }
  if (hardware.gpuSummary) {
    parts.push(`GPU: ${hardware.gpuSummary}`);
  }
  if (parts.length === 0) {
    return hardware.unavailableReason
      ? `Device hardware unavailable (${hardware.unavailableReason}).`
      : "Target device hardware details are unavailable — choose conservative peak estimates.";
  }
  return hardware.unavailableReason
    ? `${parts.join(" · ")} (${hardware.unavailableReason})`
    : parts.join(" · ");
}

/** Why a ticket goes ahead of others here. A blocker goes first whatever its own switch says. */
function LeaseRankBadge({ lease }: { readonly lease: VibeResourceLeaseEntry }) {
  if (lease.blocker) {
    return (
      <VibeBlockerBadge
        kind={lease.blocker}
        effect="goes ahead of all other work for this device"
        className="px-1.5 py-0.5"
        data-testid="vibe-resource-blocker"
      />
    );
  }
  return lease.priorityAllocated ? <VibePriorityAllocationBadge /> : null;
}

function PriorityBadge({ priority }: { readonly priority?: VibeItemPriority | null | undefined }) {
  if (!priority) return null;
  const styles: Record<VibeItemPriority, string> = {
    blocker: "border-rose-500/40 bg-rose-500/12 text-rose-800 dark:text-rose-200",
    high: "border-amber-500/40 bg-amber-500/12 text-amber-800 dark:text-amber-200",
    medium: "border-border/70 bg-background/80 text-muted-foreground",
    low: "border-border/60 bg-background/60 text-muted-foreground/80",
  };
  return (
    <span
      data-lease-priority={priority}
      className={cn(
        "inline-flex shrink-0 items-center rounded-full border px-1.5 py-0.5 text-micro font-medium capitalize",
        styles[priority],
      )}
    >
      {priority}
    </span>
  );
}

function PresetResourceIcon({ presetId }: { readonly presetId: VibeHostResourcePresetId | null }) {
  if (presetId === "cpu") return <CpuIcon aria-hidden="true" className="size-3.5 shrink-0" />;
  if (presetId === "memory") {
    return <MemoryStickIcon aria-hidden="true" className="size-3.5 shrink-0" />;
  }
  if (presetId === "gpu") return <HardDriveIcon aria-hidden="true" className="size-3.5 shrink-0" />;
  return <LayersIcon aria-hidden="true" className="size-3.5 shrink-0" />;
}

function LeaseRoleBadge({ threadId }: { readonly threadId: VibeResourceLeaseEntry["threadId"] }) {
  if (!threadId || !isVibeReviewThreadId(threadId)) return null;
  return (
    <span
      data-lease-role="reviewer"
      className="inline-flex shrink-0 items-center rounded-full border border-violet-500/35 bg-violet-500/12 px-1.5 py-0.5 text-micro font-medium text-violet-800 dark:text-violet-200"
    >
      Reviewer
    </span>
  );
}

function LeaseOriginBadge({ origin }: { readonly origin: VibeResourceLeaseEntry["origin"] }) {
  if (!origin) return null;
  const isOnDemand = origin === "on-demand";
  return (
    <span
      data-lease-origin={origin}
      className={cn(
        "inline-flex shrink-0 items-center rounded-full border px-1.5 py-0.5 text-micro font-medium",
        isOnDemand
          ? "border-amber-500/40 bg-amber-500/12 text-amber-800 dark:text-amber-200"
          : "border-sky-500/35 bg-sky-500/10 text-sky-800 dark:text-sky-200",
      )}
    >
      {isOnDemand ? "On-demand" : "Reserved"}
    </span>
  );
}

/**
 * Single-row compact board strip showing this device's shared resource pool:
 * compact resource triggers with usage and waiting counts (never showing inline
 * thread names), backed by Usage-style per-resource popovers revealing full
 * In use and Waiting lists with owner Revoke / Cancel wait controls.
 * Renders nothing when no device resources are configured or active.
 */
export function VibeHostResourcesStrip({
  environmentId,
  projectId,
  resources,
  enabledResources,
  deviceLabel,
  onSelectItem,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly resources: ReadonlyArray<VibeHostResourceState>;
  readonly enabledResources?: ReadonlyArray<VibeHostResourceConfig> | undefined;
  readonly deviceLabel?: string | undefined;
  readonly onSelectItem?: (itemId: VibeItemId) => void;
}) {
  const visibleResources =
    enabledResources === undefined
      ? resources
      : (() => {
          const enabledKeys = new Set(
            enabledResources.map((entry) => vibeHostResourceKey(entry.name)),
          );
          if (enabledKeys.size === 0) return [];
          return resources.filter((resource) =>
            enabledKeys.has(vibeHostResourceKey(resource.name)),
          );
        })();
  const revokeLease = useAtomCommand(vibeEnvironment.revokeResourceLease, {
    reportFailure: false,
  });
  const revokeGuard = usePendingActionGuard();
  const hoverCapable = useMediaQuery("(hover: hover) and (pointer: fine)");
  const [openResourceKey, setOpenResourceKey] = useState<string | null>(null);
  const pointerDownTriggerKeyRef = useRef<string | null>(null);
  const suppressFocusOpenKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (openResourceKey === null) return;
    const stillPresent = visibleResources.some(
      (resource) => vibeHostResourceKey(resource.name) === openResourceKey,
    );
    if (!stillPresent) {
      setOpenResourceKey(null);
    }
  }, [openResourceKey, visibleResources]);

  if (visibleResources.length === 0) return null;

  const handleRevoke = async (leaseId: VibeResourceLeaseId, resourceName: string) => {
    await revokeGuard.run(leaseId, async () => {
      const result = await revokeLease({
        environmentId,
        input: { projectId, leaseId },
      });
      if (result._tag === "Success") {
        toastManager.add({
          type: "success",
          title: `Revoked ${resourceName} reservation`,
        });
      } else {
        toastManager.add({
          type: "error",
          title: `Could not revoke ${resourceName} reservation`,
          description: describeCommandFailure(
            result,
            `Could not revoke ${resourceName} reservation.`,
          ),
        });
      }
    });
  };

  return (
    <section
      aria-label="Device resources"
      data-testid="vibe-host-resources-strip"
      className="flex shrink-0 flex-nowrap items-center gap-2 overflow-x-auto overflow-y-hidden overscroll-x-contain overscroll-y-none touch-pan-x border-b border-border/60 bg-muted/20 px-3 py-1.5 text-xs [scrollbar-width:none] [&::-webkit-scrollbar]:hidden md:px-5"
    >
      <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap font-semibold text-muted-foreground">
        <CpuIcon aria-hidden="true" className="size-3.5 shrink-0" />
        <span>Device pool</span>
        {deviceLabel ? (
          <span className="hidden max-w-40 truncate rounded-full border border-border/70 bg-background/80 px-1.5 py-0.5 text-micro font-medium text-foreground/80 sm:inline-block">
            {deviceLabel}
          </span>
        ) : null}
      </span>
      <div className="flex min-w-0 shrink-0 flex-nowrap items-center gap-1.5">
        {visibleResources.map((resource) => {
          const resourceKey = vibeHostResourceKey(resource.name);
          const mode: VibeHostResourceMode = resource.mode ?? "count";
          const isPercentage = mode === "percentage";
          const budgetCap =
            resource.budgetCap ??
            (isPercentage ? VIBE_PERCENTAGE_RESOURCE_BUDGET_CAP : resource.capacity);
          const used =
            resource.used ?? resource.holders.reduce((sum, entry) => sum + (entry.amount ?? 1), 0);
          const excess = resource.excess ?? Math.max(0, used - budgetCap);
          const overBudget = resource.overBudget ?? excess > 0;
          const busy = used >= budgetCap;
          const usageText = isPercentage ? `${used}%/${budgetCap}%` : `${used}/${budgetCap}`;
          const excessText = isPercentage ? `+${excess}%` : `+${excess}`;
          const presetId = resource.presetId ?? inferVibeHostResourcePresetId(resource.name);
          const isOpen = openResourceKey === resourceKey;
          const waitCount = resource.queue.length;
          const summaryAriaLabel = `${resource.name}: ${
            isPercentage ? `${used}% of ${budgetCap}% cap` : `${used} of ${budgetCap}`
          } in use${overBudget ? `, over budget by ${excessText}` : ""}${
            waitCount > 0 ? `, ${waitCount} waiting` : used === 0 ? ", idle" : ""
          }. Show ${resource.name} details`;

          return (
            <Popover
              key={resource.name}
              open={isOpen}
              onOpenChange={(nextOpen, eventDetails) => {
                if (nextOpen) {
                  setOpenResourceKey(resourceKey);
                } else {
                  if (eventDetails?.reason === "escape-key") {
                    suppressFocusOpenKeyRef.current = resourceKey;
                  }
                  setOpenResourceKey((current) => (current === resourceKey ? null : current));
                }
              }}
            >
              <PopoverTrigger
                openOnHover={hoverCapable}
                delay={150}
                closeDelay={150}
                aria-label={summaryAriaLabel}
                data-testid={`vibe-host-resource-${resource.name}`}
                data-resource-key={resourceKey}
                onPointerDown={() => {
                  pointerDownTriggerKeyRef.current = resourceKey;
                }}
                onClick={() => {
                  pointerDownTriggerKeyRef.current = null;
                }}
                onFocus={() => {
                  if (suppressFocusOpenKeyRef.current === resourceKey) {
                    suppressFocusOpenKeyRef.current = null;
                    return;
                  }
                  if (pointerDownTriggerKeyRef.current === resourceKey) {
                    pointerDownTriggerKeyRef.current = null;
                    return;
                  }
                  setOpenResourceKey(resourceKey);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && isOpen) {
                    event.stopPropagation();
                    suppressFocusOpenKeyRef.current = resourceKey;
                    setOpenResourceKey(null);
                  }
                }}
                className={cn(
                  "relative inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-2 py-1 text-caption font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:after:absolute pointer-coarse:after:-inset-x-1 pointer-coarse:after:-inset-y-2",
                  isOpen
                    ? "border-primary/60 bg-background text-foreground shadow-xs"
                    : "border-border/70 bg-background/90 text-foreground hover:border-border hover:bg-background",
                )}
              >
                <span className="inline-flex items-center gap-1 font-semibold text-foreground">
                  <PresetResourceIcon presetId={presetId} />
                  <span>{resource.name}</span>
                </span>
                <span
                  className={cn(
                    "rounded-full px-1.5 py-0.5 font-mono text-micro font-medium tabular-nums",
                    overBudget
                      ? "bg-rose-500/15 text-rose-800 dark:text-rose-200"
                      : busy
                        ? "bg-amber-500/15 text-amber-800 dark:text-amber-300"
                        : "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
                  )}
                >
                  {usageText}
                </span>
                {overBudget ? (
                  <span
                    data-testid={`vibe-host-resource-over-budget-${resource.name}`}
                    className="rounded-full border border-rose-500/40 bg-rose-500/12 px-1.5 py-0.5 font-mono text-micro font-semibold tabular-nums text-rose-800 dark:text-rose-200"
                  >
                    Over {excessText}
                  </span>
                ) : null}
                {waitCount > 0 ? (
                  <span
                    data-testid={`vibe-host-resource-wait-count-${resource.name}`}
                    className="rounded-full border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 font-mono text-micro font-medium tabular-nums text-amber-800 dark:text-amber-200"
                  >
                    {waitCount} waiting
                  </span>
                ) : used === 0 ? (
                  <span className="hidden text-caption text-muted-foreground sm:inline">Idle</span>
                ) : null}
              </PopoverTrigger>
              <PopoverPopup
                align="start"
                side="bottom"
                sideOffset={8}
                aria-label={`${resource.name} device pool details`}
                data-testid={`vibe-host-resource-popover-${resource.name}`}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    suppressFocusOpenKeyRef.current = resourceKey;
                    setOpenResourceKey(null);
                  }
                }}
                className="w-[min(22rem,calc(100vw-1rem))] border border-border/80 bg-popover shadow-[0_24px_64px_-24px_rgba(0,0,0,0.75)]"
                viewportClassName="max-h-[min(28rem,calc(100dvh-2rem),var(--available-height,100dvh))] p-3"
              >
                <div className="flex min-w-0 flex-col gap-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2">
                    <div className="flex items-center gap-1.5 font-semibold text-foreground">
                      <PresetResourceIcon presetId={presetId} />
                      <span>{resource.name}</span>
                      <span
                        className={cn(
                          "rounded-full px-1.5 py-0.5 font-mono text-micro font-medium tabular-nums",
                          overBudget
                            ? "bg-rose-500/15 text-rose-800 dark:text-rose-200"
                            : busy
                              ? "bg-amber-500/15 text-amber-800 dark:text-amber-300"
                              : "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
                        )}
                      >
                        {usageText}
                      </span>
                    </div>
                    <span className="text-caption text-muted-foreground tabular-nums">
                      {overBudget
                        ? `Over by ${excessText}`
                        : waitCount > 0
                          ? `${waitCount} waiting`
                          : used === 0
                            ? "Idle"
                            : "No queue"}
                    </span>
                  </div>

                  {overBudget ? (
                    <div
                      role="status"
                      data-testid={`vibe-host-resource-popover-over-budget-${resource.name}`}
                      className="rounded-md border border-rose-500/35 bg-rose-500/10 px-2 py-1.5 text-caption text-rose-900 dark:text-rose-100"
                    >
                      Over budget by <span className="font-mono font-semibold">{excessText}</span>.
                      Running work continues; new conflicting starts wait until capacity returns.
                    </div>
                  ) : null}

                  {/* In use section */}
                  <div
                    data-testid={`vibe-host-resource-popover-in-use-${resource.name}`}
                    className="flex flex-col gap-1.5"
                  >
                    <div className="flex items-center justify-between">
                      <h4 className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}>
                        In use ({resource.holders.length})
                      </h4>
                    </div>
                    {resource.holders.length === 0 ? (
                      <p className="text-caption text-muted-foreground">
                        No tasks currently using {resource.name}.
                      </p>
                    ) : (
                      <ul className="flex flex-col gap-1.5">
                        {resource.holders.map((holder) => {
                          const itemId = holder.itemId;
                          const sameBoard = itemId !== null && holder.projectId === projectId;
                          const busyRevoke = revokeGuard.isPending(holder.leaseId);
                          const projectTag =
                            !sameBoard && holder.projectName
                              ? holder.projectName
                              : !sameBoard
                                ? "other project"
                                : null;
                          return (
                            <li
                              key={holder.leaseId}
                              data-testid={`vibe-host-resource-holder-${holder.leaseId}`}
                              className="flex items-start justify-between gap-2 rounded-md border border-sky-500/25 bg-sky-500/8 px-2 py-1.5 text-caption text-foreground"
                            >
                              <div className="flex min-w-0 flex-1 flex-col gap-1">
                                {sameBoard && onSelectItem ? (
                                  <button
                                    type="button"
                                    className="break-words text-left font-medium leading-snug text-foreground underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                                    onClick={() => {
                                      suppressFocusOpenKeyRef.current = resourceKey;
                                      setOpenResourceKey(null);
                                      onSelectItem(itemId);
                                    }}
                                  >
                                    {holder.itemTitle}
                                  </button>
                                ) : (
                                  <span className="break-words font-medium leading-snug text-foreground">
                                    {holder.itemTitle}
                                  </span>
                                )}
                                <div className="flex flex-wrap items-center gap-1">
                                  <span className="rounded-full border border-sky-500/35 bg-background/80 px-1.5 py-0.5 font-mono text-micro font-semibold tabular-nums text-sky-900 dark:text-sky-100">
                                    {formatVibeResourceAmount(
                                      holder.amount ?? 1,
                                      holder.unit ?? (isPercentage ? "percent" : "count"),
                                    )}
                                  </span>
                                  <span className="text-micro font-medium text-sky-800 dark:text-sky-200">
                                    {holder.state === "granted" ? "Granted" : "In use"}
                                  </span>
                                  <LeaseRoleBadge threadId={holder.threadId} />
                                  <LeaseRankBadge lease={holder} />
                                  <PriorityBadge priority={holder.priority} />
                                  <LeaseOriginBadge origin={holder.origin} />
                                  {projectTag ? (
                                    <span className="rounded-full border border-border/70 bg-background/80 px-1.5 py-0.5 text-micro text-muted-foreground">
                                      {projectTag}
                                    </span>
                                  ) : null}
                                </div>
                              </div>
                              {sameBoard ? (
                                <button
                                  type="button"
                                  disabled={busyRevoke}
                                  aria-label={`Revoke ${resource.name} reservation for ${holder.itemTitle}`}
                                  title="Revoke reservation"
                                  onClick={() => void handleRevoke(holder.leaseId, resource.name)}
                                  className="relative inline-flex shrink-0 items-center gap-0.5 rounded border border-sky-500/30 bg-background/80 px-1.5 py-0.5 text-micro font-medium text-sky-800 hover:bg-sky-500/15 focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50 pointer-coarse:after:absolute pointer-coarse:after:-inset-1.5 dark:text-sky-200"
                                >
                                  <XIcon aria-hidden="true" className="size-2.5" />
                                  Revoke
                                </button>
                              ) : null}
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>

                  {/* Blockers, deployments, allocated tickets, then the others, each by priority */}
                  <div
                    data-testid={`vibe-host-resource-popover-waiting-${resource.name}`}
                    className="flex flex-col gap-1.5 border-t border-border/50 pt-2"
                  >
                    <h4 className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}>
                      Waiting ({resource.queue.length})
                    </h4>
                    {resource.queue.length === 0 ? (
                      <p className="text-caption text-muted-foreground">
                        No tasks waiting in queue.
                      </p>
                    ) : (
                      <ol className="flex flex-col gap-1.5">
                        {resource.queue.map((waiter, index) => {
                          const itemId = waiter.itemId;
                          const sameBoard = itemId !== null && waiter.projectId === projectId;
                          const busyRevoke = revokeGuard.isPending(waiter.leaseId);
                          const projectTag =
                            !sameBoard && waiter.projectName
                              ? waiter.projectName
                              : !sameBoard
                                ? "other project"
                                : null;
                          const position = waiter.position ?? index + 1;
                          return (
                            <li
                              key={waiter.leaseId}
                              data-testid={`vibe-host-resource-waiter-${waiter.leaseId}`}
                              className="flex items-start justify-between gap-2 rounded-md border border-amber-500/30 bg-amber-500/8 px-2 py-1.5 text-caption text-foreground"
                            >
                              <div className="flex min-w-0 flex-1 items-start gap-1.5">
                                <span className="mt-0.5 shrink-0 font-mono text-micro font-semibold tabular-nums text-amber-800 dark:text-amber-200">
                                  #{position}
                                </span>
                                <div className="flex min-w-0 flex-1 flex-col gap-1">
                                  {sameBoard && onSelectItem ? (
                                    <button
                                      type="button"
                                      className="break-words text-left font-medium leading-snug text-foreground underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                                      onClick={() => {
                                        suppressFocusOpenKeyRef.current = resourceKey;
                                        setOpenResourceKey(null);
                                        onSelectItem(itemId);
                                      }}
                                    >
                                      {waiter.itemTitle}
                                    </button>
                                  ) : (
                                    <span className="break-words font-medium leading-snug text-foreground">
                                      {waiter.itemTitle}
                                    </span>
                                  )}
                                  <div className="flex flex-wrap items-center gap-1">
                                    <span className="rounded-full border border-amber-500/35 bg-background/80 px-1.5 py-0.5 font-mono text-micro font-semibold tabular-nums text-amber-900 dark:text-amber-100">
                                      {formatVibeResourceAmount(
                                        waiter.amount ?? 1,
                                        waiter.unit ?? (isPercentage ? "percent" : "count"),
                                      )}
                                    </span>
                                    <LeaseRoleBadge threadId={waiter.threadId} />
                                    <LeaseRankBadge lease={waiter} />
                                    <PriorityBadge priority={waiter.priority} />
                                    <LeaseOriginBadge origin={waiter.origin} />
                                    {projectTag ? (
                                      <span className="rounded-full border border-border/70 bg-background/80 px-1.5 py-0.5 text-micro text-muted-foreground">
                                        {projectTag}
                                      </span>
                                    ) : null}
                                  </div>
                                </div>
                              </div>
                              {sameBoard ? (
                                <button
                                  type="button"
                                  disabled={busyRevoke}
                                  aria-label={`Cancel ${resource.name} wait for ${waiter.itemTitle}`}
                                  title="Cancel wait"
                                  onClick={() => void handleRevoke(waiter.leaseId, resource.name)}
                                  className="relative inline-flex shrink-0 items-center gap-0.5 rounded border border-amber-500/35 bg-background/80 px-1.5 py-0.5 text-micro font-medium text-amber-800 hover:bg-amber-500/15 focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50 pointer-coarse:after:absolute pointer-coarse:after:-inset-1.5 dark:text-amber-200"
                                >
                                  <XIcon aria-hidden="true" className="size-2.5" />
                                  Cancel
                                </button>
                              ) : null}
                            </li>
                          );
                        })}
                      </ol>
                    )}
                  </div>
                </div>
              </PopoverPopup>
            </Popover>
          );
        })}
      </div>
    </section>
  );
}

/**
 * Compact optional selector used in ticket creation and item detail panels so
 * owners or agents can mark heavy items with only the device resources they need.
 * Routine tasks leave every chip unselected without an extra prompt.
 */
export function VibeRequiredResourcesSelector({
  availableResources,
  selected,
  onChange,
  disabled = false,
  deviceLabel,
  deviceHardware,
  deployment = false,
  idPrefix = "vibe-required-resources",
  activeLeases,
  onRevokeLease,
  isRevokingLease,
}: {
  readonly availableResources: ReadonlyArray<VibeHostResourceConfig>;
  readonly selected: ReadonlyArray<VibeResourceEstimate>;
  readonly onChange: (next: ReadonlyArray<VibeResourceEstimate>) => void;
  readonly disabled?: boolean;
  readonly deviceLabel?: string | undefined;
  readonly deviceHardware?: VibeDeviceHardwareSummary | null | undefined;
  readonly idPrefix?: string;
  readonly deployment?: boolean;
  readonly activeLeases?: ReadonlyArray<VibeResourceLeaseEntry> | undefined;
  readonly onRevokeLease?: (leaseId: VibeResourceLeaseId, resourceName: string) => void;
  readonly isRevokingLease?: (leaseId: VibeResourceLeaseId) => boolean;
}) {
  const [amountDrafts, setAmountDrafts] = useState<Readonly<Record<string, string>>>({});
  const [validationError, setValidationError] = useState<string | null>(null);
  const liveLeases = activeLeases ?? [];
  if (availableResources.length === 0 && liveLeases.length === 0 && selected.length === 0) {
    return null;
  }

  const selectedByKey = new Map(
    selected.map((entry) => [vibeHostResourceKey(entry.resource), entry]),
  );
  const unavailable = deployment
    ? selected.filter(
        (entry) =>
          !availableResources.some(
            (resource) =>
              vibeHostResourceKey(resource.name) === vibeHostResourceKey(entry.resource),
          ),
      )
    : [];
  const hasOnDemandOnly =
    selected.length === 0 &&
    liveLeases.length > 0 &&
    liveLeases.every((lease) => lease.origin !== "reserved");

  const toggleResource = (resource: VibeHostResourceConfig) => {
    const key = vibeHostResourceKey(resource.name);
    setValidationError(null);
    if (selectedByKey.has(key)) {
      setAmountDrafts((prev) => {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
      onChange(selected.filter((entry) => vibeHostResourceKey(entry.resource) !== key));
    } else {
      const mode = vibeHostResourceEffectiveMode(resource);
      const unit = vibeHostResourceUnit(mode);
      const defaultAmount = mode === "percentage" ? 50 : 1;
      onChange([
        ...selected,
        {
          resource: resource.name,
          amount: NonNegativeInt.make(defaultAmount),
          unit,
        },
      ]);
    }
  };

  const commitAmountDraft = (resource: VibeHostResourceConfig, current: VibeResourceEstimate) => {
    const key = vibeHostResourceKey(resource.name);
    const raw = amountDrafts[key];
    if (raw === undefined) return;
    const mode = vibeHostResourceEffectiveMode(resource);
    const max = vibeHostResourceBudgetCap(resource);
    const parsed = parseEstimateDraft(raw, max);
    if (parsed === null) {
      setValidationError(
        mode === "percentage"
          ? `"${resource.name}" estimate must be a whole number from 1 to ${max}%.`
          : `"${resource.name}" estimate must be a whole number from 1 to ${max} ${max === 1 ? "slot" : "slots"}.`,
      );
      return;
    }
    setValidationError(null);
    setAmountDrafts((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    if (parsed === current.amount && current.legacyFallback !== true) return;
    const unit = vibeHostResourceUnit(mode);
    onChange(
      selected.map((entry) =>
        vibeHostResourceKey(entry.resource) === key
          ? {
              resource: resource.name,
              amount: NonNegativeInt.make(parsed),
              unit,
            }
          : entry,
      ),
    );
  };

  return (
    <div
      data-testid={`${idPrefix}-selector`}
      className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-border/60 bg-muted/20 px-2.5 py-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className={cn(VIBE_FIELD_LABEL_CLASS, "font-semibold text-foreground/85")}>
          {deployment ? "Deployment resources" : "Heavy device resources"}{" "}
          <span className="font-normal text-muted-foreground">(optional)</span>
        </span>
        <span className="text-caption text-muted-foreground">
          {selected.length === 0
            ? deployment
              ? "No reservation"
              : "Routine task — runs without reserving"
            : `${selected.length} estimated on ${deviceLabel ?? "this device"}`}
        </span>
      </div>
      {deviceHardware !== undefined ? (
        <p
          data-testid={`${idPrefix}-hardware`}
          className="text-micro leading-snug text-muted-foreground"
        >
          {formatDeviceHardwareLine(deviceHardware)}
        </p>
      ) : null}
      {availableResources.length > 0 ? (
        <div
          className="flex flex-wrap items-center gap-1.5"
          role="group"
          aria-label={deployment ? "Deployment resources" : "Heavy device resources"}
        >
          {availableResources.map((resource) => {
            const key = vibeHostResourceKey(resource.name);
            const selectedEntry = selectedByKey.get(key);
            const isSelected = selectedEntry !== undefined;
            const mode = vibeHostResourceEffectiveMode(resource);
            const max = vibeHostResourceBudgetCap(resource);
            const presetId = resource.presetId ?? inferVibeHostResourcePresetId(resource.name);
            return (
              <div
                key={resource.name}
                className={cn(
                  "inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium transition-colors",
                  isSelected
                    ? "border-primary/60 bg-primary/12 text-foreground"
                    : "border-border/70 bg-background/90 text-muted-foreground hover:border-border hover:text-foreground",
                )}
              >
                <button
                  type="button"
                  disabled={disabled}
                  aria-pressed={isSelected}
                  data-testid={`${idPrefix}-chip-${key}`}
                  onClick={() => toggleResource(resource)}
                  className="inline-flex items-center gap-1.5 focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                >
                  {isSelected ? (
                    <CheckIcon aria-hidden="true" className="size-3 shrink-0 text-primary" />
                  ) : (
                    <PresetResourceIcon presetId={presetId} />
                  )}
                  <span>{resource.name}</span>
                  {!isSelected ? (
                    <span className="font-mono text-micro tabular-nums opacity-75">
                      {mode === "percentage" ? `≤${max}%` : `${max}`}
                    </span>
                  ) : null}
                </button>
                {isSelected && selectedEntry ? (
                  <span className="inline-flex items-center gap-1 pl-0.5">
                    <Input
                      type="text"
                      size="sm"
                      inputMode="numeric"
                      aria-label={`${resource.name} peak estimate (${mode === "percentage" ? "percent" : "slots"})`}
                      data-testid={`${idPrefix}-amount-${key}`}
                      value={amountDrafts[key] ?? String(selectedEntry.amount)}
                      onChange={(event) => {
                        setAmountDrafts((prev) => ({ ...prev, [key]: event.target.value }));
                        if (validationError) setValidationError(null);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          commitAmountDraft(resource, selectedEntry);
                        } else if (event.key === "Escape") {
                          event.preventDefault();
                          setAmountDrafts((prev) => {
                            const next = { ...prev };
                            delete next[key];
                            return next;
                          });
                          setValidationError(null);
                        }
                      }}
                      onBlur={() => commitAmountDraft(resource, selectedEntry)}
                      disabled={disabled}
                      className="w-11 shrink-0 border-input/80 bg-background/90 text-xs sm:text-xs shadow-xs/4"
                      inputClassName="h-5.5 px-1 text-center font-mono text-caption tabular-nums leading-4"
                    />
                    <span className="font-mono text-micro text-muted-foreground">
                      {mode === "percentage" ? "%" : selectedEntry.amount === 1 ? "slot" : "slots"}
                    </span>
                    {selectedEntry.legacyFallback ? (
                      <span
                        data-testid={`${idPrefix}-legacy-${key}`}
                        title="Converted from a legacy reservation without an explicit numeric estimate"
                        className="rounded-full border border-amber-500/40 bg-amber-500/12 px-1 py-0.25 text-micro font-medium text-amber-800 dark:text-amber-200"
                      >
                        Legacy
                      </span>
                    ) : null}
                  </span>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
      {unavailable.length ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span>Unavailable: {unavailable.map((entry) => entry.resource).join(", ")}</span>
          <Button
            type="button"
            size="xs"
            disabled={disabled}
            onClick={() => onChange(selected.filter((entry) => !unavailable.includes(entry)))}
          >
            Remove unavailable
          </Button>
        </div>
      ) : null}
      {deployment ? (
        <p className="text-caption text-muted-foreground">
          Future deployments wait for all selected resources and release them when finished.
        </p>
      ) : null}
      {validationError ? (
        <p role="alert" className={VIBE_FIELD_ERROR_CLASS}>
          {validationError}
        </p>
      ) : null}
      {liveLeases.length > 0 ? (
        <div
          data-testid={`${idPrefix}-live-leases`}
          className="mt-1 flex min-w-0 flex-col gap-1.5 border-t border-border/50 pt-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-1">
            <span className={cn(SECTION_LABEL_CLASS, "text-muted-foreground")}>
              {hasOnDemandOnly ? "Active on-demand leases" : "Active device leases"}
            </span>
            {hasOnDemandOnly ? (
              <span className="text-micro text-amber-800 dark:text-amber-300">
                Requested during this run (saved reservations off)
              </span>
            ) : null}
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {liveLeases.map((lease) => {
              const presetId = inferVibeHostResourcePresetId(lease.resource);
              const isWaiting = lease.state === "waiting";
              const isOnDemand = lease.origin === "on-demand";
              const revoking = isRevokingLease?.(lease.leaseId) ?? false;
              const statusLabel = isWaiting
                ? `Waiting #${lease.position ?? 1}`
                : lease.state === "granted"
                  ? "Granted"
                  : "In use";
              return (
                <span
                  key={lease.leaseId}
                  data-testid={`${idPrefix}-live-lease-${vibeHostResourceKey(lease.resource)}`}
                  data-lease-origin={lease.origin ?? "unknown"}
                  className={cn(
                    "inline-flex max-w-full min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 rounded-md border px-2 py-0.5 text-caption",
                    isWaiting
                      ? "border-amber-500/35 bg-amber-500/10 text-amber-900 dark:text-amber-100"
                      : isOnDemand
                        ? "border-amber-500/40 bg-amber-500/10 text-foreground"
                        : "border-sky-500/35 bg-sky-500/10 text-foreground",
                  )}
                >
                  <PresetResourceIcon presetId={presetId} />
                  <span className="min-w-0 break-words font-medium">{lease.resource}</span>
                  {lease.amount !== undefined && lease.unit !== undefined ? (
                    <span className="shrink-0 whitespace-nowrap font-mono text-micro font-semibold tabular-nums">
                      {formatVibeResourceAmount(lease.amount, lease.unit)}
                    </span>
                  ) : null}
                  <span className="shrink-0 whitespace-nowrap text-micro text-muted-foreground">
                    {statusLabel}
                  </span>
                  <LeaseRoleBadge threadId={lease.threadId} />
                  <LeaseOriginBadge origin={lease.origin} />
                  {onRevokeLease ? (
                    <button
                      type="button"
                      disabled={revoking}
                      aria-label={
                        isWaiting
                          ? `Cancel ${lease.resource} wait for ${lease.itemTitle}`
                          : `Revoke ${lease.resource} reservation for ${lease.itemTitle}`
                      }
                      onClick={() => onRevokeLease(lease.leaseId, lease.resource)}
                      className="relative inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded px-1 py-0.5 text-micro font-medium text-muted-foreground hover:bg-background/80 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50 pointer-coarse:after:absolute pointer-coarse:after:-inset-1.5"
                    >
                      <XIcon aria-hidden="true" className="size-2.5" />
                      {isWaiting ? "Cancel" : "Revoke"}
                    </button>
                  ) : null}
                </span>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Shared device-wide resource pool configuration panel.
 *
 * Offers editable CPU, GPU, and Memory presets plus reusable custom resources
 * (e.g. Unity Editor) shared across every project on this execution device.
 */
export function VibeHostResourcesSettingsSection({
  environmentId,
  projectId,
  hostResources,
  deviceLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly hostResources: ReadonlyArray<VibeHostResourceConfig>;
  readonly deviceLabel?: string | undefined;
}) {
  const updateBoard = useAtomCommand(vibeEnvironment.updateBoard, { reportFailure: false });
  const [nameInput, setNameInput] = useState("");
  const [customMode, setCustomMode] = useState<VibeHostResourceMode>("count");
  const [capacityInput, setCapacityInput] = useState("1");
  const [capacityDrafts, setCapacityDrafts] = useState<Readonly<Record<string, string>>>({});
  const saveGuard = usePendingActionGuard();
  const saving = saveGuard.isPending("save");
  const [error, setError] = useState<string | null>(null);

  const byKey = new Map(hostResources.map((entry) => [vibeHostResourceKey(entry.name), entry]));
  const presetKeys = new Set(
    VIBE_DEVICE_RESOURCE_PRESETS.map((preset) => vibeHostResourceKey(preset.name)),
  );
  const customResources = hostResources.filter(
    (entry) =>
      entry.presetId == null &&
      !presetKeys.has(vibeHostResourceKey(entry.name)) &&
      inferVibeHostResourcePresetId(entry.name) === null,
  );

  const clearCapacityDraft = (name: string) => {
    setCapacityDrafts((prev) => {
      if (!(name in prev)) return prev;
      const next = { ...prev };
      delete next[name];
      return next;
    });
  };

  const persistResources = async (next: ReadonlyArray<VibeHostResourceConfig>) => {
    const outcome = await saveGuard.run("save", async () => {
      setError(null);
      const result = await updateBoard({
        environmentId,
        input: { projectId, hostResources: next },
      });
      if (result._tag === "Success") {
        return true;
      }
      setError(describeCommandFailure(result, "Could not update device resources."));
      return false;
    });
    return outcome === true;
  };

  const handleTogglePreset = async (preset: (typeof VIBE_DEVICE_RESOURCE_PRESETS)[number]) => {
    const key = vibeHostResourceKey(preset.name);
    const existing = byKey.get(key);
    if (existing) {
      const next = hostResources.filter((entry) => vibeHostResourceKey(entry.name) !== key);
      const ok = await persistResources(next);
      if (ok) clearCapacityDraft(existing.name);
      return;
    }
    const candidate = normalizeVibeHostResources([
      ...hostResources,
      {
        name: preset.name,
        kind: "preset",
        presetId: preset.presetId,
        mode: preset.defaultMode,
        capacity: preset.defaultCapacity,
      },
    ]);
    if (!candidate.ok) {
      setError(candidate.detail);
      return;
    }
    await persistResources(candidate.resources);
  };

  const handleToggleResourceMode = async (
    resource: VibeHostResourceConfig,
    nextMode: VibeHostResourceMode,
  ) => {
    const currentMode = vibeHostResourceEffectiveMode(resource);
    if (currentMode === nextMode || saving) return;
    const nextCapacity =
      nextMode === "percentage"
        ? NonNegativeInt.make(VIBE_PERCENTAGE_RESOURCE_BUDGET_CAP)
        : NonNegativeInt.make(
            resource.capacity >= 1 && resource.capacity <= VIBE_MAX_HOST_RESOURCE_CAPACITY
              ? resource.capacity
              : 1,
          );
    const next = hostResources.map((entry) =>
      entry.name === resource.name ? { ...entry, mode: nextMode, capacity: nextCapacity } : entry,
    );
    const ok = await persistResources(next);
    if (ok) clearCapacityDraft(resource.name);
  };

  const handleAddCustom = async (event: FormEvent) => {
    event.preventDefault();
    const parsedCapacity =
      customMode === "percentage"
        ? VIBE_PERCENTAGE_RESOURCE_BUDGET_CAP
        : parseCapacityDraft(capacityInput.trim() || "1");
    if (parsedCapacity === null) {
      setError(`Slots must be a whole number between 1 and ${VIBE_MAX_HOST_RESOURCE_CAPACITY}.`);
      return;
    }
    const candidate = normalizeVibeHostResources([
      ...hostResources,
      { name: nameInput, kind: "custom", mode: customMode, capacity: parsedCapacity },
    ]);
    if (!candidate.ok) {
      setError(candidate.detail);
      return;
    }
    const ok = await persistResources(candidate.resources);
    if (ok) {
      setNameInput("");
      setCustomMode("count");
      setCapacityInput("1");
    }
  };

  const handleRemove = async (name: string) => {
    const key = vibeHostResourceKey(name);
    const next = hostResources.filter((entry) => vibeHostResourceKey(entry.name) !== key);
    const ok = await persistResources(next);
    if (ok) {
      clearCapacityDraft(name);
    }
  };

  const commitCapacityDraft = async (resource: VibeHostResourceConfig) => {
    const raw = capacityDrafts[resource.name];
    if (raw === undefined || saving) return;
    const trimmed = raw.trim();
    if (trimmed === String(resource.capacity)) {
      clearCapacityDraft(resource.name);
      setError(null);
      return;
    }
    const parsed = parseCapacityDraft(trimmed);
    if (parsed === null) {
      setError(
        `Slots for "${resource.name}" must be a whole number between 1 and ${VIBE_MAX_HOST_RESOURCE_CAPACITY}.`,
      );
      return;
    }
    const next = hostResources.map((entry) =>
      entry.name === resource.name ? { ...entry, capacity: NonNegativeInt.make(parsed) } : entry,
    );
    const ok = await persistResources(next);
    if (ok) {
      clearCapacityDraft(resource.name);
    }
  };

  const handleCapacityKeyDown = (
    event: KeyboardEvent<HTMLInputElement>,
    resource: VibeHostResourceConfig,
  ) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void commitCapacityDraft(resource);
    } else if (event.key === "Escape") {
      event.preventDefault();
      clearCapacityDraft(resource.name);
      setError(null);
    }
  };

  return (
    <div
      data-testid="vibe-host-resources-settings"
      className="flex flex-col gap-3 border-t border-border/50 pt-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-semibold text-foreground">Device resources</span>
            <span className="rounded-full border border-border/70 bg-muted/40 px-2 py-0.5 text-micro font-medium text-muted-foreground">
              {hostResources.length === 0 ? "Off" : `${hostResources.length} active`}
            </span>
            {deviceLabel ? (
              <span className="rounded-full border border-border/70 bg-background/80 px-2 py-0.5 text-micro font-medium text-foreground/80">
                {deviceLabel}
              </span>
            ) : null}
          </div>
          <p className={VIBE_FIELD_HELPER_CLASS}>
            Shared across all projects on this device. Percentage resources (CPU, GPU, Memory by
            default) cap total reservations at 90%; count resources obey configured slots. In the
            queue, merge and deploy blockers go first, then tickets with priority resource
            allocation, then by priority (blocker, high, medium, low).
          </p>
        </div>
      </div>

      {/* Editable built-in presets: CPU, GPU, Memory */}
      <div className="flex flex-col gap-1.5">
        <span className={VIBE_FIELD_LABEL_CLASS}>Presets</span>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {VIBE_DEVICE_RESOURCE_PRESETS.map((preset) => {
            const active = byKey.get(vibeHostResourceKey(preset.name));
            return (
              <div
                key={preset.presetId}
                data-testid={`vibe-device-preset-${preset.presetId}`}
                className={cn(
                  "flex flex-col gap-2 rounded-lg border px-2.5 py-2 transition-colors",
                  active ? "border-primary/45 bg-primary/5" : "border-border/70 bg-background/70",
                )}
              >
                <button
                  type="button"
                  disabled={saving}
                  data-testid={`vibe-device-preset-toggle-${preset.presetId}`}
                  aria-pressed={Boolean(active)}
                  aria-label={`${active ? "Disable" : "Enable"} ${preset.name} preset`}
                  onClick={() => void handleTogglePreset(preset)}
                  className="flex min-w-0 w-full items-center gap-2 text-left focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                >
                  <span
                    className={cn(
                      "inline-flex size-4 shrink-0 items-center justify-center rounded border",
                      active
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-input bg-background",
                    )}
                  >
                    {active ? <CheckIcon aria-hidden="true" className="size-3" /> : null}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1 text-xs font-medium text-foreground">
                      <PresetResourceIcon presetId={preset.presetId} />
                      <span>{preset.name}</span>
                    </div>
                    <p
                      className="truncate text-micro text-muted-foreground"
                      title={preset.description}
                    >
                      {preset.description}
                    </p>
                  </div>
                </button>
                {active ? (
                  <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-border/50 pt-1.5">
                    <div
                      role="group"
                      aria-label={`Reservation mode for ${active.name}`}
                      className="inline-flex items-center gap-1.5 rounded-md border border-border/70 bg-background/90 p-0.5 text-micro"
                    >
                      <button
                        type="button"
                        disabled={saving}
                        aria-pressed={vibeHostResourceEffectiveMode(active) === "percentage"}
                        data-testid={`vibe-resource-mode-percentage-${preset.presetId}`}
                        onClick={() => void handleToggleResourceMode(active, "percentage")}
                        className={cn(
                          "inline-flex min-h-6 min-w-7 items-center justify-center rounded px-2 py-0.5 font-medium transition-colors",
                          vibeHostResourceEffectiveMode(active) === "percentage"
                            ? "bg-primary text-primary-foreground"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        %
                      </button>
                      <button
                        type="button"
                        disabled={saving}
                        aria-pressed={vibeHostResourceEffectiveMode(active) === "count"}
                        data-testid={`vibe-resource-mode-count-${preset.presetId}`}
                        onClick={() => void handleToggleResourceMode(active, "count")}
                        className={cn(
                          "inline-flex min-h-6 min-w-7 items-center justify-center rounded px-2 py-0.5 font-medium transition-colors",
                          vibeHostResourceEffectiveMode(active) === "count"
                            ? "bg-primary text-primary-foreground"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        Slots
                      </button>
                    </div>
                    {vibeHostResourceEffectiveMode(active) === "percentage" ? (
                      <span
                        data-testid={`vibe-resource-cap-${preset.presetId}`}
                        className="rounded-full border border-border/70 bg-muted/40 px-1.5 py-0.5 font-mono text-micro tabular-nums text-muted-foreground"
                      >
                        90% cap
                      </span>
                    ) : (
                      <label className="flex shrink-0 items-center gap-1 text-micro text-muted-foreground">
                        <span>Slots</span>
                        <Input
                          type="text"
                          size="sm"
                          inputMode="numeric"
                          aria-label={`Capacity for ${active.name}`}
                          value={capacityDrafts[active.name] ?? String(active.capacity)}
                          onChange={(event) => {
                            const nextValue = event.target.value;
                            setCapacityDrafts((prev) => ({ ...prev, [active.name]: nextValue }));
                            if (error) setError(null);
                          }}
                          onKeyDown={(event) => handleCapacityKeyDown(event, active)}
                          onBlur={() => void commitCapacityDraft(active)}
                          disabled={saving}
                          className="w-12 shrink-0 border-input/80 bg-background/90 text-xs sm:text-xs shadow-xs/4"
                          inputClassName="h-7 px-1 text-center font-mono text-xs tabular-nums leading-5"
                        />
                      </label>
                    )}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>

      {/* Reusable custom device resources (e.g. Unity Editor) */}
      <div className="flex flex-col gap-1.5">
        <span className={VIBE_FIELD_LABEL_CLASS}>Custom resources</span>

        {customResources.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            {customResources.map((resource) => (
              <div
                key={resource.name}
                data-testid={`vibe-custom-resource-${vibeHostResourceKey(resource.name)}`}
                className="inline-flex items-center gap-2 rounded-lg border border-border/70 bg-background/90 px-2.5 py-1 text-xs"
              >
                <span className="inline-flex items-center gap-1 font-medium text-foreground">
                  <PresetResourceIcon presetId={null} />
                  <span>{resource.name}</span>
                </span>
                <div
                  role="group"
                  aria-label={`Reservation mode for ${resource.name}`}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border/70 bg-background/90 p-0.5 text-micro"
                >
                  <button
                    type="button"
                    disabled={saving}
                    aria-pressed={vibeHostResourceEffectiveMode(resource) === "percentage"}
                    onClick={() => void handleToggleResourceMode(resource, "percentage")}
                    className={cn(
                      "inline-flex min-h-6 min-w-7 items-center justify-center rounded px-2 py-0.5 font-medium transition-colors",
                      vibeHostResourceEffectiveMode(resource) === "percentage"
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    %
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    aria-pressed={vibeHostResourceEffectiveMode(resource) === "count"}
                    onClick={() => void handleToggleResourceMode(resource, "count")}
                    className={cn(
                      "inline-flex min-h-6 min-w-7 items-center justify-center rounded px-2 py-0.5 font-medium transition-colors",
                      vibeHostResourceEffectiveMode(resource) === "count"
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    Slots
                  </button>
                </div>
                {vibeHostResourceEffectiveMode(resource) === "percentage" ? (
                  <span className="rounded-full border border-border/70 bg-muted/40 px-1.5 py-0.5 font-mono text-micro tabular-nums text-muted-foreground">
                    90% cap
                  </span>
                ) : (
                  <label className="inline-flex items-center gap-1 text-micro text-muted-foreground">
                    <span>Slots</span>
                    <Input
                      type="text"
                      size="sm"
                      inputMode="numeric"
                      aria-label={`Capacity for ${resource.name}`}
                      value={capacityDrafts[resource.name] ?? String(resource.capacity)}
                      onChange={(event) => {
                        const nextValue = event.target.value;
                        setCapacityDrafts((prev) => ({ ...prev, [resource.name]: nextValue }));
                        if (error) setError(null);
                      }}
                      onKeyDown={(event) => handleCapacityKeyDown(event, resource)}
                      onBlur={() => void commitCapacityDraft(resource)}
                      disabled={saving}
                      className="w-12 shrink-0 border-input/80 bg-background/90 text-xs sm:text-xs shadow-xs/4"
                      inputClassName="h-7 px-1 text-center font-mono text-xs tabular-nums leading-5"
                    />
                  </label>
                )}
                <button
                  type="button"
                  disabled={saving}
                  aria-label={`Remove device resource ${resource.name}`}
                  onClick={() => void handleRemove(resource.name)}
                  className="inline-flex items-center rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
                >
                  <Trash2Icon aria-hidden="true" className="size-3.5" />
                </button>
              </div>
            ))}
          </div>
        ) : null}

        {hostResources.length < VIBE_MAX_HOST_RESOURCES ? (
          <form
            onSubmit={(event) => void handleAddCustom(event)}
            className="grid grid-cols-1 items-end gap-2 sm:grid-cols-[minmax(0,1fr)_auto_auto_auto]"
          >
            <div className="flex min-w-0 flex-col gap-1">
              <label htmlFor="vibe-device-resource-name" className={VIBE_FIELD_LABEL_CLASS}>
                Resource name
              </label>
              <Input
                id="vibe-device-resource-name"
                type="text"
                size="sm"
                value={nameInput}
                onChange={(event) => {
                  setNameInput(event.target.value);
                  if (error) setError(null);
                }}
                placeholder="e.g. Unity Editor"
                aria-label="New device resource name"
                disabled={saving}
                className={cn(VIBE_COMPACT_INPUT_CLASS, "w-full min-w-0")}
                inputClassName={VIBE_COMPACT_INPUT_INNER_CLASS}
              />
            </div>
            <div className="flex flex-col gap-1">
              <span className={VIBE_FIELD_LABEL_CLASS}>Mode</span>
              <div
                role="group"
                aria-label="New device resource mode"
                className="inline-flex h-8 sm:h-7.5 items-center rounded-md border border-input/80 bg-background/90 p-0.5 text-xs"
              >
                <button
                  type="button"
                  disabled={saving}
                  aria-pressed={customMode === "count"}
                  onClick={() => setCustomMode("count")}
                  className={cn(
                    "rounded px-2 py-0.5 text-caption font-medium transition-colors",
                    customMode === "count"
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  Slots
                </button>
                <button
                  type="button"
                  disabled={saving}
                  aria-pressed={customMode === "percentage"}
                  onClick={() => setCustomMode("percentage")}
                  className={cn(
                    "rounded px-2 py-0.5 text-caption font-medium transition-colors",
                    customMode === "percentage"
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  %
                </button>
              </div>
            </div>
            {customMode === "count" ? (
              <div className="flex flex-col gap-1">
                <label htmlFor="vibe-device-resource-slots" className={VIBE_FIELD_LABEL_CLASS}>
                  Slots
                </label>
                <Input
                  id="vibe-device-resource-slots"
                  type="number"
                  size="sm"
                  min={1}
                  max={VIBE_MAX_HOST_RESOURCE_CAPACITY}
                  value={capacityInput}
                  onChange={(event) => {
                    setCapacityInput(event.target.value);
                    if (error) setError(null);
                  }}
                  aria-label="New device resource capacity"
                  title="Simultaneous reservations allowed across all projects on this device"
                  disabled={saving}
                  className={VIBE_NUMERIC_INPUT_CLASS}
                  inputClassName={VIBE_NUMERIC_INPUT_INNER_CLASS}
                />
              </div>
            ) : (
              <div className="flex flex-col gap-1">
                <span className={VIBE_FIELD_LABEL_CLASS}>Cap</span>
                <span className="inline-flex h-8 sm:h-7.5 items-center rounded-md border border-border/70 bg-muted/40 px-2.5 font-mono text-xs tabular-nums text-muted-foreground">
                  90%
                </span>
              </div>
            )}
            <Button
              type="submit"
              size="sm"
              variant="outline"
              disabled={saving || nameInput.trim().length === 0}
              className="h-8 sm:h-7.5 shrink-0 px-3"
            >
              <PlusIcon aria-hidden="true" className="size-3.5" />
              Add resource
            </Button>
          </form>
        ) : null}
      </div>

      {error ? (
        <p role="alert" className={VIBE_FIELD_ERROR_CLASS}>
          {error}
        </p>
      ) : null}
    </div>
  );
}
