import type { VibeBoardStatus, VibeItem, VibeItemCounts, VibeItemId } from "@t3tools/contracts";
import { vibeItemTakesAgentSlot } from "@t3tools/shared/vibe";

export type VibeBoardDisplayStatusKind = "deploying" | "running" | "idle" | "paused";

export type VibeBoardDisplayStatusLabel = "Deploying" | "Running" | "Idle" | "Paused" | "Pausing";

export interface VibeBoardDisplayStatus {
  readonly kind: VibeBoardDisplayStatusKind;
  readonly label: VibeBoardDisplayStatusLabel;
  /** Persisted scheduler toggle: true unless explicitly paused (uninitialized boards default to enabled on open). */
  readonly isSchedulerEnabled: boolean;
  /** Active items currently holding an agent slot (including Needs you). */
  readonly activeAgents: number;
  /** Queued or running release deployments. */
  readonly activeDeployCount: number;
  /** Board is paused for new queue claims while in-flight agents are still finishing. */
  readonly isDraining: boolean;
}

function sanitizeNonNegativeInt(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

/** Older environments include merging items in reviewing and omit the separate count. */
export function countActiveVibeAgentsFromSummary(
  counts: Pick<VibeItemCounts, "working" | "reviewing" | "merging"> &
    Partial<Pick<VibeItemCounts, "needsYou">>,
): number {
  return (
    sanitizeNonNegativeInt(counts.working) +
    sanitizeNonNegativeInt(counts.reviewing) +
    sanitizeNonNegativeInt(counts.merging ?? 0) +
    sanitizeNonNegativeInt(counts.needsYou ?? 0)
  );
}

/**
 * Counts active agents from a full board snapshot's item list. Pass the board's
 * hold `blockerId` to leave out merges parked behind it, which give their slots
 * back (`vibeMergeParkedBehindHold`).
 */
export function countActiveVibeAgentsFromItems(
  items: ReadonlyArray<
    Pick<VibeItem, "itemId" | "status" | "workspaceKind"> & Partial<Pick<VibeItem, "attention">>
  >,
  blockerId: VibeItemId | null = null,
): number {
  let count = 0;
  for (const item of items) {
    if (vibeItemTakesAgentSlot(item, blockerId)) {
      count += 1;
    }
  }
  return count;
}

/** Deployments take precedence and can continue with the item scheduler paused. */
export function resolveVibeBoardDisplayStatus(input: {
  readonly boardStatus: VibeBoardStatus | null | undefined;
  readonly activeAgents: number;
  readonly activeDeployCount?: number | undefined;
}): VibeBoardDisplayStatus {
  const activeAgents = sanitizeNonNegativeInt(input.activeAgents);
  const activeDeployCount = sanitizeNonNegativeInt(input.activeDeployCount ?? 0);
  const isSchedulerEnabled = input.boardStatus !== "paused";
  const isDraining = !isSchedulerEnabled && activeAgents > 0;
  const activity = { activeAgents, activeDeployCount, isSchedulerEnabled, isDraining };

  if (activeDeployCount > 0) {
    return { ...activity, kind: "deploying", label: "Deploying" };
  }

  if (!isSchedulerEnabled) {
    return {
      kind: "paused",
      label: isDraining ? "Pausing" : "Paused",
      ...activity,
    };
  }

  if (activeAgents > 0) {
    return {
      kind: "running",
      label: "Running",
      ...activity,
    };
  }

  return {
    kind: "idle",
    label: "Idle",
    ...activity,
  };
}

/** Accessible description explaining what the board's display status means. */
export function formatVibeBoardDisplayStatusTitle(status: VibeBoardDisplayStatus): string {
  switch (status.kind) {
    case "deploying": {
      const deployment = status.activeDeployCount === 1 ? "deployment" : "deployments";
      const activity = `Deploying — ${status.activeDeployCount} release ${deployment} queued or running`;
      if (!status.isSchedulerEnabled) {
        if (status.isDraining) {
          return `${activity} (board is paused — ${status.activeAgents} active ${status.activeAgents === 1 ? "agent" : "agents"} finishing)`;
        }
        return `${activity} (board is paused)`;
      }
      if (status.activeAgents > 0) {
        return `${activity}, ${status.activeAgents} active ${status.activeAgents === 1 ? "agent" : "agents"} running`;
      }
      return activity;
    }
    case "running":
      return `${status.activeAgents} active ${status.activeAgents === 1 ? "agent" : "agents"} running`;
    case "idle":
      return "Board is enabled and idle — no active agents";
    case "paused":
      if (status.isDraining) {
        return `Board is paused — ${status.activeAgents} active ${status.activeAgents === 1 ? "agent" : "agents"} finishing`;
      }
      return "Board is paused — queued items will not start automatically";
  }
}

export interface VibeOverviewRankInput {
  readonly displayStatus: Pick<
    VibeBoardDisplayStatus,
    "kind" | "isSchedulerEnabled" | "activeAgents"
  > | null;
  readonly needsYou: number;
  readonly readyToRelease: number;
  readonly queued: number;
  readonly done: number;
  readonly tokens30d: number;
}

/**
 * Priority tier for sorting project cards on the Vibe overview page (lower sorts first).
 * Empty idle boards do not outrank active non-Vibe projects with recent token usage.
 */
export function vibeOverviewPriorityRank(entry: VibeOverviewRankInput): number {
  const activeAgents = entry.displayStatus?.activeAgents ?? 0;
  const isSchedulerEnabled = entry.displayStatus?.isSchedulerEnabled ?? false;

  if (
    entry.displayStatus?.kind === "deploying" ||
    activeAgents > 0 ||
    entry.needsYou > 0 ||
    entry.readyToRelease > 0
  ) {
    return 0;
  }
  if (isSchedulerEnabled && entry.queued > 0) {
    return 1;
  }
  if (entry.queued > 0 || entry.done > 0) {
    return 2;
  }
  if (entry.tokens30d > 0) {
    return 3;
  }
  return 4;
}
