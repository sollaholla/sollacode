import type { VibeBoardStatus, VibeItemCounts, VibeItemStatus } from "@t3tools/contracts";
import { vibeItemHoldsAgentSlot } from "@t3tools/shared/vibe";

export type VibeBoardDisplayStatusKind = "running" | "idle" | "paused";

export type VibeBoardDisplayStatusLabel = "Running" | "Idle" | "Paused" | "Pausing";

export interface VibeBoardDisplayStatus {
  readonly kind: VibeBoardDisplayStatusKind;
  readonly label: VibeBoardDisplayStatusLabel;
  /** Persisted scheduler toggle: true unless explicitly paused (uninitialized boards default to enabled on open). */
  readonly isSchedulerEnabled: boolean;
  /** Active items currently holding an agent slot (working, reviewing, or merging). */
  readonly activeAgents: number;
  /** Board is paused for new queue claims while in-flight agents are still finishing. */
  readonly isDraining: boolean;
}

function sanitizeNonNegativeInt(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

/**
 * Counts active agents from a `VibeBoardSummary`'s `counts`.
 * Note: server `VibeBoards.overview` folds `"merging"` items into `counts.reviewing`.
 */
export function countActiveVibeAgentsFromSummary(
  counts: Pick<VibeItemCounts, "working" | "reviewing">,
): number {
  return sanitizeNonNegativeInt(counts.working) + sanitizeNonNegativeInt(counts.reviewing);
}

/** Counts active agents from a full board snapshot's item list. */
export function countActiveVibeAgentsFromItems(
  items: ReadonlyArray<{ readonly status: VibeItemStatus }>,
): number {
  let count = 0;
  for (const item of items) {
    if (vibeItemHoldsAgentSlot(item.status)) {
      count += 1;
    }
  }
  return count;
}

/**
 * Derives the user-facing display status of a Vibe board from its persisted
 * scheduler toggle (`board.status`) and the number of currently active agents.
 *
 * A board only displays as `"Running"` when its scheduler is enabled AND at
 * least one agent is actively working, reviewing, or merging. An enabled (or
 * not-yet-initialized) board with zero active agents displays as `"Idle"`.
 * An explicitly paused board displays as `"Paused"` when idle or `"Pausing"`
 * (`isDraining: true`) while in-flight agents are still finishing.
 */
export function resolveVibeBoardDisplayStatus(input: {
  readonly boardStatus: VibeBoardStatus | null | undefined;
  readonly activeAgents: number;
}): VibeBoardDisplayStatus {
  const activeAgents = sanitizeNonNegativeInt(input.activeAgents);
  const isSchedulerEnabled = input.boardStatus !== "paused";

  if (!isSchedulerEnabled) {
    const isDraining = activeAgents > 0;
    return {
      kind: "paused",
      label: isDraining ? "Pausing" : "Paused",
      isSchedulerEnabled: false,
      activeAgents,
      isDraining,
    };
  }

  if (activeAgents > 0) {
    return {
      kind: "running",
      label: "Running",
      isSchedulerEnabled: true,
      activeAgents,
      isDraining: false,
    };
  }

  return {
    kind: "idle",
    label: "Idle",
    isSchedulerEnabled: true,
    activeAgents: 0,
    isDraining: false,
  };
}

/** Accessible description explaining what the board's display status means. */
export function formatVibeBoardDisplayStatusTitle(status: VibeBoardDisplayStatus): string {
  switch (status.kind) {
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
    "isSchedulerEnabled" | "activeAgents"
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

  if (activeAgents > 0 || entry.needsYou > 0 || entry.readyToRelease > 0) {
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
