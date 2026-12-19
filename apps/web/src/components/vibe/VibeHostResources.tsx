import {
  NonNegativeInt,
  VIBE_MAX_HOST_RESOURCE_CAPACITY,
  VIBE_MAX_HOST_RESOURCES,
  type EnvironmentId,
  type ProjectId,
  type VibeHostResourceConfig,
  type VibeHostResourcePresetId,
  type VibeHostResourceState,
  type VibeItemId,
  type VibeResourceLeaseId,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  VIBE_DEVICE_RESOURCE_PRESETS,
  inferVibeHostResourcePresetId,
  normalizeVibeHostResources,
  vibeHostResourceKey,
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
import { useState, type FormEvent, type KeyboardEvent } from "react";

import { useAtomCommand } from "../../state/use-atom-command";
import { cn } from "../../lib/utils";
import { vibeEnvironment } from "../../state/vibe";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { usePendingActionGuard } from "./usePendingActionGuard";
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

function PresetResourceIcon({ presetId }: { readonly presetId: VibeHostResourcePresetId | null }) {
  if (presetId === "cpu") return <CpuIcon aria-hidden="true" className="size-3.5 shrink-0" />;
  if (presetId === "memory") {
    return <MemoryStickIcon aria-hidden="true" className="size-3.5 shrink-0" />;
  }
  if (presetId === "gpu") return <HardDriveIcon aria-hidden="true" className="size-3.5 shrink-0" />;
  return <LayersIcon aria-hidden="true" className="size-3.5 shrink-0" />;
}

/**
 * Compact board strip showing this device's shared resource pool: configured capacities,
 * active holders across all projects on this device, FIFO waiting queue, and owner Revoke actions.
 * Renders nothing when no device resources are configured or active.
 */
export function VibeHostResourcesStrip({
  environmentId,
  projectId,
  resources,
  deviceLabel,
  onSelectItem,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly resources: ReadonlyArray<VibeHostResourceState>;
  readonly deviceLabel?: string | undefined;
  readonly onSelectItem?: (itemId: VibeItemId) => void;
}) {
  const revokeLease = useAtomCommand(vibeEnvironment.revokeResourceLease, {
    reportFailure: false,
  });
  const revokeGuard = usePendingActionGuard();

  if (resources.length === 0) return null;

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
      className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/60 bg-muted/20 px-3 py-2 text-xs md:px-5"
    >
      <span className="inline-flex shrink-0 items-center gap-1.5 font-semibold text-muted-foreground">
        <CpuIcon aria-hidden="true" className="size-3.5" />
        <span>Device pool</span>
        {deviceLabel ? (
          <span className="rounded-full border border-border/70 bg-background/80 px-1.5 py-0.5 text-[10px] font-medium text-foreground/80">
            {deviceLabel}
          </span>
        ) : null}
      </span>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
        {resources.map((resource) => {
          const busy = resource.holders.length >= resource.capacity;
          const presetId = resource.presetId ?? inferVibeHostResourcePresetId(resource.name);
          return (
            <div
              key={resource.name}
              data-testid={`vibe-host-resource-${resource.name}`}
              className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 rounded-lg border border-border/70 bg-background/90 px-2.5 py-1"
            >
              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-foreground">
                <PresetResourceIcon presetId={presetId} />
                <span>{resource.name}</span>
              </span>
              <span
                className={cn(
                  "rounded-full px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums",
                  busy
                    ? "bg-amber-500/15 text-amber-800 dark:text-amber-300"
                    : "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
                )}
              >
                {resource.holders.length}/{resource.capacity}
              </span>

              {resource.holders.length === 0 && resource.queue.length === 0 ? (
                <span className="text-[11px] text-muted-foreground">Idle</span>
              ) : null}

              {resource.holders.map((holder) => {
                const sameBoard = holder.projectId === projectId;
                const busyRevoke = revokeGuard.isPending(holder.leaseId);
                const projectTag =
                  !sameBoard && holder.projectName
                    ? holder.projectName
                    : !sameBoard
                      ? "other project"
                      : null;
                return (
                  <span
                    key={holder.leaseId}
                    data-testid={`vibe-host-resource-holder-${holder.leaseId}`}
                    className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 text-[11px] text-sky-900 dark:text-sky-100"
                  >
                    <span className="shrink-0 font-medium">
                      {holder.state === "granted" ? "Granted:" : "In use:"}
                    </span>
                    {sameBoard && onSelectItem ? (
                      <button
                        type="button"
                        className="max-w-40 truncate underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                        title={holder.itemTitle}
                        onClick={() => onSelectItem(holder.itemId)}
                      >
                        {holder.itemTitle}
                      </button>
                    ) : (
                      <span
                        className="max-w-48 truncate"
                        title={
                          projectTag ? `${holder.itemTitle} (${projectTag})` : holder.itemTitle
                        }
                      >
                        {holder.itemTitle}
                        {projectTag ? (
                          <span className="ml-1 text-[10px] opacity-80">({projectTag})</span>
                        ) : null}
                      </span>
                    )}
                    {sameBoard ? (
                      <button
                        type="button"
                        disabled={busyRevoke}
                        aria-label={`Revoke ${resource.name} reservation for ${holder.itemTitle}`}
                        title="Revoke reservation"
                        onClick={() => void handleRevoke(holder.leaseId, resource.name)}
                        className="inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[10px] font-medium text-sky-800 hover:bg-sky-500/20 focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50 dark:text-sky-200"
                      >
                        <XIcon aria-hidden="true" className="size-2.5" />
                        Revoke
                      </button>
                    ) : null}
                  </span>
                );
              })}

              {resource.queue.length > 0 ? (
                <div className="flex min-w-0 flex-wrap items-center gap-1">
                  <span className="text-[10px] font-medium text-muted-foreground">Waiting:</span>
                  {resource.queue.map((waiter) => {
                    const sameBoard = waiter.projectId === projectId;
                    const busyRevoke = revokeGuard.isPending(waiter.leaseId);
                    const projectTag =
                      !sameBoard && waiter.projectName
                        ? waiter.projectName
                        : !sameBoard
                          ? "other project"
                          : null;
                    return (
                      <span
                        key={waiter.leaseId}
                        data-testid={`vibe-host-resource-waiter-${waiter.leaseId}`}
                        className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[11px] text-amber-900 dark:text-amber-100"
                      >
                        <span className="shrink-0 font-mono text-[10px] font-semibold">
                          #{waiter.position ?? 1}
                        </span>
                        {sameBoard && onSelectItem ? (
                          <button
                            type="button"
                            className="max-w-36 truncate underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                            title={waiter.itemTitle}
                            onClick={() => onSelectItem(waiter.itemId)}
                          >
                            {waiter.itemTitle}
                          </button>
                        ) : (
                          <span
                            className="max-w-44 truncate"
                            title={
                              projectTag ? `${waiter.itemTitle} (${projectTag})` : waiter.itemTitle
                            }
                          >
                            {waiter.itemTitle}
                            {projectTag ? (
                              <span className="ml-1 text-[10px] opacity-80">({projectTag})</span>
                            ) : null}
                          </span>
                        )}
                        {sameBoard ? (
                          <button
                            type="button"
                            disabled={busyRevoke}
                            aria-label={`Cancel ${resource.name} wait for ${waiter.itemTitle}`}
                            title="Cancel wait"
                            onClick={() => void handleRevoke(waiter.leaseId, resource.name)}
                            className="inline-flex shrink-0 items-center rounded p-0.5 text-amber-800 hover:bg-amber-500/20 focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50 dark:text-amber-200"
                          >
                            <XIcon aria-hidden="true" className="size-2.5" />
                          </button>
                        ) : null}
                      </span>
                    );
                  })}
                </div>
              ) : null}
            </div>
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
  idPrefix = "vibe-required-resources",
}: {
  readonly availableResources: ReadonlyArray<VibeHostResourceConfig>;
  readonly selected: ReadonlyArray<string>;
  readonly onChange: (next: ReadonlyArray<string>) => void;
  readonly disabled?: boolean;
  readonly deviceLabel?: string | undefined;
  readonly idPrefix?: string;
}) {
  if (availableResources.length === 0) return null;

  const selectedKeys = new Set(selected.map((name) => vibeHostResourceKey(name)));

  const toggleResource = (name: string) => {
    const key = vibeHostResourceKey(name);
    if (selectedKeys.has(key)) {
      onChange(selected.filter((entry) => vibeHostResourceKey(entry) !== key));
    } else {
      onChange([...selected, name]);
    }
  };

  return (
    <div
      data-testid={`${idPrefix}-selector`}
      className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-muted/20 px-2.5 py-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className={cn(VIBE_FIELD_LABEL_CLASS, "font-semibold text-foreground/85")}>
          Heavy device resources{" "}
          <span className="font-normal text-muted-foreground">(optional)</span>
        </span>
        <span className="text-[11px] text-muted-foreground">
          {selected.length === 0
            ? "Routine task — runs without reserving"
            : `${selected.length} reserved on ${deviceLabel ?? "this device"}`}
        </span>
      </div>
      <div
        className="flex flex-wrap items-center gap-1.5"
        role="group"
        aria-label="Heavy device resources"
      >
        {availableResources.map((resource) => {
          const key = vibeHostResourceKey(resource.name);
          const isSelected = selectedKeys.has(key);
          const presetId = resource.presetId ?? inferVibeHostResourcePresetId(resource.name);
          return (
            <button
              key={resource.name}
              type="button"
              disabled={disabled}
              aria-pressed={isSelected}
              data-testid={`${idPrefix}-chip-${key}`}
              onClick={() => toggleResource(resource.name)}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50",
                isSelected
                  ? "border-primary/60 bg-primary/12 text-foreground"
                  : "border-border/70 bg-background/90 text-muted-foreground hover:border-border hover:text-foreground",
              )}
            >
              {isSelected ? (
                <CheckIcon aria-hidden="true" className="size-3 shrink-0 text-primary" />
              ) : (
                <PresetResourceIcon presetId={presetId} />
              )}
              <span>{resource.name}</span>
              <span className="font-mono text-[10px] tabular-nums opacity-75">
                {resource.capacity}
              </span>
            </button>
          );
        })}
      </div>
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
        capacity: preset.defaultCapacity,
      },
    ]);
    if (!candidate.ok) {
      setError(candidate.detail);
      return;
    }
    await persistResources(candidate.resources);
  };

  const handleAddCustom = async (event: FormEvent) => {
    event.preventDefault();
    const parsedCapacity = parseCapacityDraft(capacityInput.trim() || "1");
    if (parsedCapacity === null) {
      setError(`Slots must be a whole number between 1 and ${VIBE_MAX_HOST_RESOURCE_CAPACITY}.`);
      return;
    }
    const candidate = normalizeVibeHostResources([
      ...hostResources,
      { name: nameInput, kind: "custom", capacity: parsedCapacity },
    ]);
    if (!candidate.ok) {
      setError(candidate.detail);
      return;
    }
    const ok = await persistResources(candidate.resources);
    if (ok) {
      setNameInput("");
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
            <span className="rounded-full border border-border/70 bg-muted/40 px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
              {hostResources.length === 0 ? "Off" : `${hostResources.length} active`}
            </span>
            {deviceLabel ? (
              <span className="rounded-full border border-border/70 bg-background/80 px-2 py-0.5 text-[10px] font-medium text-foreground/80">
                {deviceLabel}
              </span>
            ) : null}
          </div>
          <p className={VIBE_FIELD_HELPER_CLASS}>
            Shared across all projects on this device. Agents reserve them only for heavy work;
            routine tasks run unreserved, and waiting tasks free their worker slot in FIFO order.
          </p>
        </div>
      </div>

      {/* Editable built-in presets: CPU, GPU, Memory */}
      <div className="flex flex-col gap-1.5">
        <span className={VIBE_FIELD_LABEL_CLASS}>Presets</span>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          {VIBE_DEVICE_RESOURCE_PRESETS.map((preset) => {
            const active = byKey.get(vibeHostResourceKey(preset.name));
            return (
              <div
                key={preset.presetId}
                data-testid={`vibe-device-preset-${preset.presetId}`}
                className={cn(
                  "flex items-center justify-between gap-2 rounded-lg border px-2.5 py-2 transition-colors",
                  active ? "border-primary/45 bg-primary/5" : "border-border/70 bg-background/70",
                )}
              >
                <button
                  type="button"
                  disabled={saving}
                  aria-pressed={Boolean(active)}
                  aria-label={`${active ? "Disable" : "Enable"} ${preset.name} preset`}
                  onClick={() => void handleTogglePreset(preset)}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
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
                  <div className="min-w-0">
                    <div className="flex items-center gap-1 text-xs font-medium text-foreground">
                      <PresetResourceIcon presetId={preset.presetId} />
                      <span>{preset.name}</span>
                    </div>
                    <p
                      className="truncate text-[10px] text-muted-foreground"
                      title={preset.description}
                    >
                      {preset.description}
                    </p>
                  </div>
                </button>
                {active ? (
                  <label className="flex shrink-0 items-center gap-1 text-[10px] text-muted-foreground">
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
                      className="w-12 shrink-0 border-input/80 bg-background/90 text-xs shadow-xs/4"
                      inputClassName="h-7 px-1 text-center font-mono text-xs tabular-nums leading-5"
                    />
                  </label>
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
                <label className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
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
                    className="w-12 shrink-0 border-input/80 bg-background/90 text-xs shadow-xs/4"
                    inputClassName="h-7 px-1 text-center font-mono text-xs tabular-nums leading-5"
                  />
                </label>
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
            className="grid grid-cols-1 items-end gap-2 sm:grid-cols-[minmax(0,1fr)_auto_auto]"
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
            <Button
              type="submit"
              size="sm"
              variant="outline"
              disabled={saving || nameInput.trim().length === 0}
              className="h-8 sm:h-7.5 shrink-0 px-3 text-xs"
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
