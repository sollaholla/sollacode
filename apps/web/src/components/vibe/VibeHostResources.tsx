import {
  NonNegativeInt,
  VIBE_MAX_HOST_RESOURCE_CAPACITY,
  VIBE_MAX_HOST_RESOURCES,
  type EnvironmentId,
  type ProjectId,
  type VibeHostResourceConfig,
  type VibeHostResourceState,
  type VibeItemId,
  type VibeResourceLeaseId,
} from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { normalizeVibeHostResources } from "@t3tools/shared/vibe";
import { CpuIcon, PlusIcon, Trash2Icon, XIcon } from "lucide-react";
import { useState, type FormEvent, type KeyboardEvent } from "react";

import { useAtomCommand } from "../../state/use-atom-command";
import { cn } from "../../lib/utils";
import { vibeEnvironment } from "../../state/vibe";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";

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

/**
 * Compact board strip showing each configured host resource's active holder(s) and FIFO queue,
 * with owner Revoke actions. Renders nothing when no host resources are configured.
 */
export function VibeHostResourcesStrip({
  environmentId,
  projectId,
  resources,
  onSelectItem,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly resources: ReadonlyArray<VibeHostResourceState>;
  readonly onSelectItem?: (itemId: VibeItemId) => void;
}) {
  const revokeLease = useAtomCommand(vibeEnvironment.revokeResourceLease, {
    reportFailure: false,
  });
  const [revokingIds, setRevokingIds] = useState<ReadonlySet<VibeResourceLeaseId>>(() => new Set());

  if (resources.length === 0) return null;

  const handleRevoke = async (leaseId: VibeResourceLeaseId, resourceName: string) => {
    setRevokingIds((prev) => new Set(prev).add(leaseId));
    try {
      const result = await revokeLease({
        environmentId,
        input: { projectId, leaseId },
      });
      if (result._tag === "Success") {
        toastManager.add({
          type: "success",
          title: `Revoked ${resourceName} lease`,
        });
      } else {
        toastManager.add({
          type: "error",
          title: `Could not revoke ${resourceName} lease`,
          description: describeCommandFailure(result, `Could not revoke ${resourceName} lease.`),
        });
      }
    } finally {
      setRevokingIds((prev) => {
        const next = new Set(prev);
        next.delete(leaseId);
        return next;
      });
    }
  };

  return (
    <section
      aria-label="Host resources"
      data-testid="vibe-host-resources-strip"
      className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/60 bg-muted/20 px-3 py-2 text-xs md:px-5"
    >
      <span className="inline-flex shrink-0 items-center gap-1 font-semibold text-muted-foreground">
        <CpuIcon aria-hidden="true" className="size-3.5" />
        Host resources
      </span>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
        {resources.map((resource) => {
          const busy = resource.holders.length >= resource.capacity;
          return (
            <div
              key={resource.name}
              data-testid={`vibe-host-resource-${resource.name}`}
              className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 rounded-lg border border-border/70 bg-background/80 px-2 py-1"
            >
              <span className="font-mono text-[11px] font-semibold text-foreground">
                {resource.name}
              </span>
              <span
                className={cn(
                  "rounded-full px-1.5 py-0.5 font-mono text-[10px] font-medium",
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
                const busyRevoke = revokingIds.has(holder.leaseId);
                return (
                  <span
                    key={holder.leaseId}
                    data-testid={`vibe-host-resource-holder-${holder.leaseId}`}
                    className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 text-[11px] text-sky-900 dark:text-sky-100"
                  >
                    <span className="shrink-0 font-medium">
                      {holder.state === "granted" ? "Granted:" : "Holder:"}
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
                      <span className="max-w-40 truncate" title={holder.itemTitle}>
                        {holder.itemTitle}
                        {!sameBoard ? " (other board)" : ""}
                      </span>
                    )}
                    <button
                      type="button"
                      disabled={busyRevoke}
                      aria-label={`Revoke ${resource.name} lease for ${holder.itemTitle}`}
                      title="Revoke lease"
                      onClick={() => void handleRevoke(holder.leaseId, resource.name)}
                      className="inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[10px] font-medium text-sky-800 hover:bg-sky-500/20 focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50 dark:text-sky-200"
                    >
                      <XIcon aria-hidden="true" className="size-2.5" />
                      Revoke
                    </button>
                  </span>
                );
              })}

              {resource.queue.length > 0 ? (
                <div className="flex min-w-0 flex-wrap items-center gap-1">
                  <span className="text-[10px] font-medium text-muted-foreground">Queue:</span>
                  {resource.queue.map((waiter) => {
                    const sameBoard = waiter.projectId === projectId;
                    const busyRevoke = revokingIds.has(waiter.leaseId);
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
                          <span className="max-w-36 truncate" title={waiter.itemTitle}>
                            {waiter.itemTitle}
                            {!sameBoard ? " (other board)" : ""}
                          </span>
                        )}
                        <button
                          type="button"
                          disabled={busyRevoke}
                          aria-label={`Revoke ${resource.name} wait for ${waiter.itemTitle}`}
                          title="Cancel wait"
                          onClick={() => void handleRevoke(waiter.leaseId, resource.name)}
                          className="inline-flex shrink-0 items-center rounded p-0.5 text-amber-800 hover:bg-amber-500/20 focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50 dark:text-amber-200"
                        >
                          <XIcon aria-hidden="true" className="size-2.5" />
                        </button>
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
 * Opt-in board settings control for configuring named exclusive/bounded host resources
 * (e.g. a single game-engine editor slot) shared via a host-wide FIFO lease.
 */
export function VibeHostResourcesSettingsSection({
  environmentId,
  projectId,
  hostResources,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly hostResources: ReadonlyArray<VibeHostResourceConfig>;
}) {
  const updateBoard = useAtomCommand(vibeEnvironment.updateBoard, { reportFailure: false });
  const [nameInput, setNameInput] = useState("");
  const [capacityInput, setCapacityInput] = useState("1");
  const [capacityDrafts, setCapacityDrafts] = useState<Readonly<Record<string, string>>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const clearCapacityDraft = (name: string) => {
    setCapacityDrafts((prev) => {
      if (!(name in prev)) return prev;
      const next = { ...prev };
      delete next[name];
      return next;
    });
  };

  const persistResources = async (next: ReadonlyArray<VibeHostResourceConfig>) => {
    setSaving(true);
    setError(null);
    try {
      const result = await updateBoard({
        environmentId,
        input: { projectId, hostResources: next },
      });
      if (result._tag === "Success") {
        return true;
      }
      setError(describeCommandFailure(result, "Could not update host resources."));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleAdd = async (event: FormEvent) => {
    event.preventDefault();
    const parsedCapacity = parseCapacityDraft(capacityInput.trim() || "1");
    if (parsedCapacity === null) {
      setError(`Capacity must be a whole number between 1 and ${VIBE_MAX_HOST_RESOURCE_CAPACITY}.`);
      return;
    }
    const candidate = normalizeVibeHostResources([
      ...hostResources,
      { name: nameInput, capacity: parsedCapacity },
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
    const next = hostResources.filter((entry) => entry.name !== name);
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
        `Capacity for "${resource.name}" must be a whole number between 1 and ${VIBE_MAX_HOST_RESOURCE_CAPACITY}.`,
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
      className="flex flex-col gap-2 border-t border-border/50 pt-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="text-xs font-semibold text-foreground">Host resources</span>
          <span className="rounded-full border border-border/70 bg-muted/40 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
            {hostResources.length === 0 ? "Off" : `${hostResources.length} configured`}
          </span>
        </div>
        <span className="text-[11px] text-muted-foreground">
          Opt-in host-wide FIFO leases; waiting workers free their concurrency slot.
        </span>
      </div>

      {hostResources.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {hostResources.map((resource) => (
            <div
              key={resource.name}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border/70 bg-background/80 px-2 py-1 text-xs"
            >
              <span className="font-mono text-[11px] font-medium text-foreground">
                {resource.name}
              </span>
              <label className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
                <span>slots</span>
                <input
                  type="text"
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
                  className="h-5 w-11 rounded border border-input bg-background px-1 text-center font-mono text-[11px] text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                />
              </label>
              <button
                type="button"
                disabled={saving}
                aria-label={`Remove host resource ${resource.name}`}
                onClick={() => void handleRemove(resource.name)}
                className="inline-flex items-center rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
              >
                <Trash2Icon aria-hidden="true" className="size-3" />
              </button>
            </div>
          ))}
        </div>
      ) : null}

      {hostResources.length < VIBE_MAX_HOST_RESOURCES ? (
        <form
          onSubmit={(event) => void handleAdd(event)}
          className="flex flex-wrap items-center gap-1.5"
        >
          <Input
            type="text"
            value={nameInput}
            onChange={(event) => {
              setNameInput(event.target.value);
              if (error) setError(null);
            }}
            placeholder="Resource name (e.g. game-engine)"
            aria-label="New host resource name"
            disabled={saving}
            className="h-7 max-w-56 text-xs"
          />
          <Input
            type="number"
            min={1}
            max={VIBE_MAX_HOST_RESOURCE_CAPACITY}
            value={capacityInput}
            onChange={(event) => {
              setCapacityInput(event.target.value);
              if (error) setError(null);
            }}
            aria-label="New host resource capacity"
            title="Simultaneous lease holders allowed on this host"
            disabled={saving}
            className="h-7 w-16 text-center font-mono text-xs"
          />
          <Button
            type="submit"
            size="xs"
            variant="outline"
            disabled={saving || nameInput.trim().length === 0}
            className="h-7 text-xs"
          >
            <PlusIcon aria-hidden="true" className="size-3" />
            Add resource
          </Button>
        </form>
      ) : null}

      {error ? (
        <p role="alert" className="text-[11px] text-rose-600 dark:text-rose-400">
          {error}
        </p>
      ) : null}
    </div>
  );
}
