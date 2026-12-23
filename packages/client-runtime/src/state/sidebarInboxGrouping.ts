/**
 * Inbox view modes and status grouping for the sidebar thread list.
 *
 * - `"simple"`: one flat list of active threads (plus collapsed Snoozed and Settled shelves).
 * - `"grouped"`: active threads partitioned into "Working", "Finished", and "Idle" dropdowns.
 *
 * When a user focuses a "Finished" thread and clears its green completion checkmark,
 * the thread stays held in "Finished" until they unfocus it (switch to another thread
 * or route), then moves cleanly to "Idle".
 */

export type SidebarThreadViewMode = "simple" | "grouped";

export type SidebarInboxGroup = "working" | "finished" | "idle";

export type SidebarInboxThreadStatus =
  | "approval"
  | "input"
  | "waiting-for-slot"
  | "working"
  | "paused"
  | "failed"
  | "ready";

export const SIDEBAR_INBOX_GROUP_ORDER = ["working", "finished", "idle"] as const;

export const SIDEBAR_INBOX_GROUP_LABELS: Record<SidebarInboxGroup, string> = {
  working: "Working",
  finished: "Finished",
  idle: "Idle",
};

export const DEFAULT_SIDEBAR_INBOX_GROUP_EXPANDED: Record<SidebarInboxGroup, boolean> = {
  working: true,
  finished: true,
  idle: true,
};

export function sanitizeSidebarThreadViewMode(value: unknown): SidebarThreadViewMode {
  return value === "grouped" ? "grouped" : "simple";
}

export function sanitizeSidebarInboxGroupExpanded(
  value: unknown,
): Record<SidebarInboxGroup, boolean> {
  if (!value || typeof value !== "object") {
    return { ...DEFAULT_SIDEBAR_INBOX_GROUP_EXPANDED };
  }
  const record = value as Record<string, unknown>;
  return {
    working: record.working !== false,
    finished: record.finished !== false,
    idle: record.idle !== false,
  };
}

/**
 * Classifies an active (non-snoozed, non-settled) thread into its grouped inbox bucket.
 *
 * In-flight work (`working`, `waiting-for-slot`, `approval`, `input`) belongs in
 * `working`: a chat waiting for a slot starts by itself.
 * Threads with an unseen completion checkmark (or woken attention) — or temporarily
 * held in `finished` after clearing their checkmark while still focused — belong in `finished`.
 * Everything else rests in `idle`.
 */
export function classifySidebarInboxGroup(input: {
  readonly status: SidebarInboxThreadStatus;
  readonly hasCompletedCheckmark: boolean;
  readonly isWoke?: boolean;
  readonly isHeldFinished?: boolean;
}): SidebarInboxGroup {
  if (
    input.status === "working" ||
    input.status === "waiting-for-slot" ||
    input.status === "approval" ||
    input.status === "input"
  ) {
    return "working";
  }
  if (input.hasCompletedCheckmark || input.isWoke === true || input.isHeldFinished === true) {
    return "finished";
  }
  return "idle";
}

/**
 * Computes which single focused thread (if any) stays held in the "Finished" group
 * after its green checkmark is cleared.
 *
 * Holding only applies to the currently focused thread (`focusedThreadKey`) and releases
 * immediately when the user unfocuses it, when it resumes working, or when it leaves the
 * active list (settled/snoozed/archived/deleted).
 */
export function resolveHeldFinishedThreadKey(input: {
  readonly previousHeldKey: string | null;
  readonly focusedThreadKey: string | null;
  readonly rawFinishedKeys: ReadonlySet<string>;
  readonly workingKeys: ReadonlySet<string>;
  readonly activeKeys: ReadonlySet<string>;
}): string | null {
  const { activeKeys, focusedThreadKey, previousHeldKey, rawFinishedKeys, workingKeys } = input;
  if (focusedThreadKey === null) return null;
  if (!activeKeys.has(focusedThreadKey)) return null;
  if (workingKeys.has(focusedThreadKey)) return null;
  if (rawFinishedKeys.has(focusedThreadKey)) return focusedThreadKey;
  if (previousHeldKey === focusedThreadKey) return focusedThreadKey;
  return null;
}

/** Partitions ordered active threads into `working`, `finished`, and `idle`, preserving order. */
export function partitionSidebarInboxGroups<T>(
  threads: readonly T[],
  classify: (thread: T) => SidebarInboxGroup,
): {
  readonly working: T[];
  readonly finished: T[];
  readonly idle: T[];
} {
  const working: T[] = [];
  const finished: T[] = [];
  const idle: T[] = [];
  for (const thread of threads) {
    const group = classify(thread);
    if (group === "working") {
      working.push(thread);
    } else if (group === "finished") {
      finished.push(thread);
    } else {
      idle.push(thread);
    }
  }
  return { working, finished, idle };
}
