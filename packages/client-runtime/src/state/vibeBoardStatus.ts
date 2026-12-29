import type { VibeBoardStatus, VibeItem, VibeItemCounts, VibeItemId } from "@t3tools/contracts";
import { vibeColumnForStatus, vibeItemTakesAgentSlot } from "@t3tools/shared/vibe";

export type VibeBoardDisplayStatusKind =
  | "deploy-paused"
  | "deploying"
  | "held"
  | "running"
  | "waiting"
  | "idle"
  | "paused";

export type VibeBoardDisplayStatusLabel =
  | "Deploy paused"
  | "Deploying"
  | "Board held"
  | "Running"
  | "In progress"
  | "Waiting"
  | "Idle"
  | "Paused"
  | "Pausing";

export interface VibeBoardDisplayStatus {
  readonly kind: VibeBoardDisplayStatusKind;
  readonly label: VibeBoardDisplayStatusLabel;
  /** Persisted scheduler toggle: true unless explicitly paused (uninitialized boards default to enabled on open). */
  readonly isSchedulerEnabled: boolean;
  /** Active items currently holding an agent slot (including Needs you). */
  readonly activeAgents: number;
  readonly waitingResource?: number;
  readonly waitingMerge?: number;
  /** Queued or running release deployments. */
  readonly activeDeployCount: number;
  /** Active deployments paused in place (e.g. on a provider usage limit). */
  readonly pausedDeployCount?: number | undefined;
  /** Board is paused for new queue claims while in-flight agents are still finishing. */
  readonly isDraining: boolean;
  /** True when a deploy recovery hold or unacknowledged failed deploy is holding the board. */
  readonly isHeld?: boolean | undefined;
  readonly deployMode?: "manual" | "auto" | undefined;
  readonly failedDeployCount?: number | undefined;
  readonly uncertifiedCount?: number | undefined;
}

function sanitizeNonNegativeInt(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

/** Older environments include merging items in reviewing and omit the separate count. */
export function countActiveVibeAgentsFromSummary(
  counts: Pick<VibeItemCounts, "working" | "reviewing" | "merging"> &
    Partial<Pick<VibeItemCounts, "needsYou" | "awaitingRedeploy" | "awaitingComputer">>,
): number {
  return (
    Math.max(
      0,
      sanitizeNonNegativeInt(counts.working) +
        sanitizeNonNegativeInt(counts.reviewing) -
        sanitizeNonNegativeInt(counts.awaitingComputer ?? 0),
    ) +
    sanitizeNonNegativeInt(counts.merging ?? 0) +
    Math.max(
      0,
      sanitizeNonNegativeInt(counts.needsYou ?? 0) -
        sanitizeNonNegativeInt(counts.awaitingRedeploy ?? 0),
    )
  );
}

/**
 * Counts active agents from a full board snapshot's item list. Pass the board's
 * hold `blockerId` to leave out merges parked behind it with no agent running,
 * which give their slots back (`vibeMergeParkedBehindHold`).
 */
export function countActiveVibeAgentsFromItems(
  items: ReadonlyArray<
    Pick<VibeItem, "itemId" | "status" | "workspaceKind" | "releaseAuditRunning"> &
      Partial<Pick<VibeItem, "attention" | "mergedCommit" | "deployRecovery" | "computerWait">>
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

// A Working-column item can remain visible while its agent slot is free.
export function countVibeWorkingItems(items: readonly Pick<VibeItem, "status">[]) {
  let working = 0;
  let waitingResource = 0;
  let waitingMerge = 0;
  for (const { status } of items) {
    if (vibeColumnForStatus(status) !== "in-progress") continue;
    if (status === "waiting-resource") waitingResource++;
    else if (status === "waiting-merge") waitingMerge++;
    else working++;
  }
  return { working, waitingResource, waitingMerge };
}

export function resolveVibeBoardDisplayStatus(input: {
  readonly boardStatus: VibeBoardStatus | null | undefined;
  readonly activeAgents: number;
  readonly counts?: Partial<ReturnType<typeof countVibeWorkingItems>> | undefined;
  readonly activeDeployCount?: number | undefined;
  readonly pausedDeployCount?: number | undefined;
  readonly isHeld?: boolean | undefined;
  readonly deployMode?: "manual" | "auto" | undefined;
  readonly failedDeployCount?: number | undefined;
  readonly uncertifiedCount?: number | undefined;
}): VibeBoardDisplayStatus {
  const activeAgents = sanitizeNonNegativeInt(input.activeAgents);
  const activeDeployCount = sanitizeNonNegativeInt(input.activeDeployCount ?? 0);
  const pausedDeployCount = sanitizeNonNegativeInt(input.pausedDeployCount ?? 0);
  const failedDeployCount = sanitizeNonNegativeInt(input.failedDeployCount ?? 0);
  const uncertifiedCount = sanitizeNonNegativeInt(input.uncertifiedCount ?? 0);
  const isHeld = input.isHeld === true || failedDeployCount > 0;
  const isSchedulerEnabled = input.boardStatus !== "paused";
  const isDraining = !isSchedulerEnabled && activeAgents > 0;
  const working = sanitizeNonNegativeInt(input.counts?.working ?? 0);
  const waitingResource = sanitizeNonNegativeInt(input.counts?.waitingResource ?? 0);
  const waitingMerge = sanitizeNonNegativeInt(input.counts?.waitingMerge ?? 0);
  const activity = {
    ...(waitingResource ? { waitingResource } : {}),
    ...(waitingMerge ? { waitingMerge } : {}),
    activeAgents,
    activeDeployCount: Math.max(activeDeployCount, pausedDeployCount),
    ...(pausedDeployCount > 0 ? { pausedDeployCount } : {}),
    isSchedulerEnabled,
    isDraining,
    ...(isHeld ? { isHeld: true } : {}),
    ...(input.deployMode !== undefined ? { deployMode: input.deployMode } : {}),
    ...(failedDeployCount > 0 ? { failedDeployCount } : {}),
    ...(uncertifiedCount > 0 ? { uncertifiedCount } : {}),
  };

  if (pausedDeployCount > 0) {
    return { ...activity, kind: "deploy-paused", label: "Deploy paused" };
  }

  if (activeDeployCount > 0) {
    return { ...activity, kind: "deploying", label: "Deploying" };
  }

  if (isHeld) {
    return { ...activity, kind: "held", label: "Board held" };
  }

  if (!isSchedulerEnabled) {
    return {
      kind: "paused",
      label: isDraining ? "Pausing" : "Paused",
      ...activity,
    };
  }

  if (activeAgents > 0 || working > 0) {
    return { ...activity, kind: "running", label: activeAgents > 0 ? "Running" : "In progress" };
  }
  if (waitingResource || waitingMerge) {
    return { ...activity, kind: "waiting", label: "Waiting" };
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
    case "deploy-paused": {
      const paused = status.pausedDeployCount ?? 1;
      const queuedBehind = Math.max(0, status.activeDeployCount - paused);
      const deployment = paused === 1 ? "deployment" : "deployments";
      const base = `Deploy paused on usage limit — ${paused} ${deployment} waiting for a model or account with headroom`;
      return queuedBehind > 0 ? `${base} (${queuedBehind} queued behind)` : base;
    }
    case "deploying": {
      const deployment = status.activeDeployCount === 1 ? "deployment" : "deployments";
      const activity = `Deploying — ${status.activeDeployCount} ${deployment} queued or running`;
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
    case "held": {
      const parts = ["Board held"];
      if ((status.failedDeployCount ?? 0) > 0) parts.push("Deploy failed");
      if (status.deployMode === "manual") parts.push("Manual deploys");
      const uncertified = status.uncertifiedCount ?? 0;
      if (uncertified > 0) {
        parts.push(`${uncertified} uncertified ${uncertified === 1 ? "merge" : "merges"}`);
      }
      return parts.join(" · ");
    }
    case "running":
    case "waiting": {
      const parts: string[] = [];
      if (status.activeAgents > 0) {
        parts.push(
          `${status.activeAgents} active ${status.activeAgents === 1 ? "agent" : "agents"} running`,
        );
      } else if (status.kind === "running") {
        parts.push("Work in progress");
      }
      const addWait = (count: number, reason: string) => {
        if (count) parts.push(`${count} ${count === 1 ? "item" : "items"} waiting for ${reason}`);
      };
      addWait(status.waitingResource ?? 0, "host resources");
      addWait(status.waitingMerge ?? 0, "another item, a chat or a time");
      return parts.join(" · ");
    }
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
    entry.displayStatus?.kind === "deploy-paused" ||
    entry.displayStatus?.kind === "deploying" ||
    entry.displayStatus?.kind === "held" ||
    entry.displayStatus?.kind === "waiting" ||
    entry.displayStatus?.kind === "running" ||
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
