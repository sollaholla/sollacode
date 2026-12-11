import {
  VIBE_DEPLOY_WORKFLOW_FILE_MAX_LENGTH,
  VIBE_GRADES,
  VIBE_MAX_DEPLOY_WORKFLOW_FILES,
  type VibeDeployWorkflowFile,
  type VibeDisciplineGrade,
  type VibeGrade,
  type VibeItem,
  type VibeItemId,
  type VibeItemStatus,
  type VibeReleaseHistoryEntry,
} from "@t3tools/contracts";

export function hasUnacknowledgedDeployFailure(
  entry: Pick<VibeReleaseHistoryEntry, "deployStatus" | "deployFailureAcknowledgedAt">,
): boolean {
  return entry.deployStatus === "failed" && entry.deployFailureAcknowledgedAt == null;
}

export type VibeReleaseDeployOrderEntry = Pick<
  VibeReleaseHistoryEntry,
  "releaseId" | "baseBranch" | "status" | "createdAt" | "shippedAt" | "deployStatus"
> & {
  readonly hasSucceededDeploy?: boolean | undefined;
};

/** Normalizes a release's target branch, falling back to the board/repo branch when unset. */
export function normalizeVibeReleaseBranch(
  baseBranch: string | null | undefined,
  fallbackBranch?: string | null,
): string | null {
  const trimmed = typeof baseBranch === "string" ? baseBranch.trim() : "";
  if (trimmed.length > 0) return trimmed;
  const fallback = typeof fallbackBranch === "string" ? fallbackBranch.trim() : "";
  return fallback.length > 0 ? fallback : null;
}

/** True when a shipped release is currently deployed or has a prior succeeded deploy attempt. */
export function hasVibeReleaseEverDeployed(
  entry: Pick<VibeReleaseDeployOrderEntry, "status" | "deployStatus" | "hasSucceededDeploy">,
): boolean {
  return (
    entry.status === "shipped" &&
    (entry.deployStatus === "succeeded" || entry.hasSucceededDeploy === true)
  );
}

function compareIsoTimestamps(a: string, b: string): number {
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (Number.isFinite(aMs) && Number.isFinite(bMs)) {
    if (aMs !== bMs) return aMs < bMs ? -1 : 1;
    return 0;
  }
  return a === b ? 0 : a < b ? -1 : 1;
}

/**
 * Orders two releases chronologically by effective ship time (`shippedAt ?? createdAt`),
 * breaking ties by `createdAt` and then `releaseId`.
 * Returns `< 0` when `a` is older than `b`, `0` when equal, and `> 0` when `a` is newer.
 */
export function compareVibeReleaseOrder(
  a: Pick<VibeReleaseHistoryEntry, "releaseId" | "createdAt" | "shippedAt">,
  b: Pick<VibeReleaseHistoryEntry, "releaseId" | "createdAt" | "shippedAt">,
): number {
  const effectiveCompare = compareIsoTimestamps(
    a.shippedAt ?? a.createdAt,
    b.shippedAt ?? b.createdAt,
  );
  if (effectiveCompare !== 0) return effectiveCompare;
  const createdCompare = compareIsoTimestamps(a.createdAt, b.createdAt);
  if (createdCompare !== 0) return createdCompare;
  return a.releaseId === b.releaseId ? 0 : a.releaseId < b.releaseId ? -1 : 1;
}

/** Precomputes the newest ever-deployed release per normalized branch in a single O(N) pass. */
export function buildLatestDeployedByBranch<T extends VibeReleaseDeployOrderEntry>(
  releases: ReadonlyArray<T>,
  fallbackBranch?: string | null,
): ReadonlyMap<string | null, T> {
  const latestByBranch = new Map<string | null, T>();
  for (const candidate of releases) {
    if (!hasVibeReleaseEverDeployed(candidate)) continue;
    const branch = normalizeVibeReleaseBranch(candidate.baseBranch, fallbackBranch);
    const existing = latestByBranch.get(branch);
    if (existing === undefined || compareVibeReleaseOrder(candidate, existing) > 0) {
      latestByBranch.set(branch, candidate);
    }
  }
  return latestByBranch;
}

/** O(1) lookup against a precomputed per-branch latest-deployed map. */
export function findSupersedingDeployedReleaseFromMap<T extends VibeReleaseDeployOrderEntry>(
  target: Pick<VibeReleaseHistoryEntry, "releaseId" | "baseBranch" | "createdAt" | "shippedAt"> & {
    readonly status?: VibeReleaseHistoryEntry["status"] | undefined;
  },
  latestByBranch: ReadonlyMap<string | null, T>,
  fallbackBranch?: string | null,
): T | null {
  if (target.status !== undefined && target.status !== "shipped") return null;
  const branch = normalizeVibeReleaseBranch(target.baseBranch, fallbackBranch);
  const latest = latestByBranch.get(branch);
  if (latest === undefined || latest.releaseId === target.releaseId) return null;
  return compareVibeReleaseOrder(target, latest) < 0 ? latest : null;
}

/**
 * Returns the newest successfully deployed release on the same branch that is strictly newer
 * than `target`, or `null` when `target` is the latest deployed release, newer than it, or no
 * release has deployed on that branch yet.
 */
export function findSupersedingDeployedRelease<T extends VibeReleaseDeployOrderEntry>(
  target: Pick<VibeReleaseHistoryEntry, "releaseId" | "baseBranch" | "createdAt" | "shippedAt"> & {
    readonly status?: VibeReleaseHistoryEntry["status"] | undefined;
  },
  releases: ReadonlyArray<T>,
  fallbackBranch?: string | null,
): T | null {
  return findSupersedingDeployedReleaseFromMap(
    target,
    buildLatestDeployedByBranch(releases, fallbackBranch),
    fallbackBranch,
  );
}

/** True when a strictly newer release on the same branch has already deployed successfully. */
export function isVibeReleaseSupersededByDeploy(
  target: Pick<VibeReleaseHistoryEntry, "releaseId" | "baseBranch" | "createdAt" | "shippedAt"> & {
    readonly status?: VibeReleaseHistoryEntry["status"] | undefined;
  },
  releases: ReadonlyArray<VibeReleaseDeployOrderEntry>,
  fallbackBranch?: string | null,
): boolean {
  return findSupersedingDeployedRelease(target, releases, fallbackBranch) !== null;
}

/**
 * Returns the newest queued or running release on the same branch that is strictly newer
 * than `target`, or `null` when no strictly newer deploy is currently active.
 */
export function findNewerActiveDeploy<T extends VibeReleaseDeployOrderEntry>(
  target: Pick<VibeReleaseHistoryEntry, "releaseId" | "baseBranch" | "createdAt" | "shippedAt"> & {
    readonly status?: VibeReleaseHistoryEntry["status"] | undefined;
  },
  releases: ReadonlyArray<T>,
  fallbackBranch?: string | null,
): T | null {
  if (target.status !== undefined && target.status !== "shipped") return null;
  const targetBranch = normalizeVibeReleaseBranch(target.baseBranch, fallbackBranch);
  let latest: T | null = null;
  for (const candidate of releases) {
    if (candidate.status !== "shipped") continue;
    if (candidate.deployStatus !== "queued" && candidate.deployStatus !== "running") continue;
    if (normalizeVibeReleaseBranch(candidate.baseBranch, fallbackBranch) !== targetBranch) continue;
    if (candidate.releaseId === target.releaseId) continue;
    if (compareVibeReleaseOrder(target, candidate) >= 0) continue;
    if (latest === null || compareVibeReleaseOrder(candidate, latest) > 0) {
      latest = candidate;
    }
  }
  return latest;
}

/** Rank of a grade: 0 is the best (`A+`). */
export function vibeGradeRank(grade: VibeGrade): number {
  return VIBE_GRADES.indexOf(grade);
}

/** True when `grade` is `target` or better. */
export function vibeGradeMeetsTarget(grade: VibeGrade, target: VibeGrade): boolean {
  return vibeGradeRank(grade) <= vibeGradeRank(target);
}

/** The worst grade of a review, or `null` for a review with no grades. */
export function lowestVibeGrade(grades: ReadonlyArray<VibeDisciplineGrade>): VibeGrade | null {
  let lowest: VibeGrade | null = null;
  for (const entry of grades) {
    if (lowest === null || vibeGradeRank(entry.grade) > vibeGradeRank(lowest)) {
      lowest = entry.grade;
    }
  }
  return lowest;
}

/**
 * Whether a review passes: at least one discipline was graded and every one
 * of them is at or above the target. An empty review never passes.
 */
export function vibeReviewPasses(
  grades: ReadonlyArray<VibeDisciplineGrade>,
  target: VibeGrade,
): boolean {
  return grades.length > 0 && grades.every((entry) => vibeGradeMeetsTarget(entry.grade, target));
}

/** Board column an item shows in. Passed/merging items sit in `done`; `needs-you` has its own. */
export type VibeColumn = "queue" | "in-progress" | "in-review" | "done" | "needs-you";

export function vibeColumnForStatus(status: VibeItemStatus): VibeColumn {
  switch (status) {
    case "queued":
      return "queue";
    case "working":
      return "in-progress";
    case "reviewing":
      return "in-review";
    case "ready-to-release":
    case "merging":
    case "done":
      return "done";
    case "needs-you":
      return "needs-you";
  }
}

/** Whether an item holds one of its board's agent slots. */
/** Selects the item that owns the board's activation gate. Items arrive in queue order. */
export function vibeActivationBlocker(items: ReadonlyArray<VibeItem>): VibeItem | undefined {
  return (
    items.find((item) => item.mergePriority && vibeItemHoldsAgentSlot(item.status)) ??
    items.find((item) => item.mergePriority && item.status === "queued" && item.deployRecovery) ??
    items.find((item) => item.mergePriority && item.status === "needs-you" && item.deployRecovery)
  );
}

/** Starting work is exclusive to the current blocker, after pending interrupts clear. */
export function vibeCanActivate(
  gate: { readonly blockerId: VibeItemId | null; readonly pendingInterrupts: boolean },
  itemId?: VibeItemId,
): boolean {
  return !gate.pendingInterrupts && (gate.blockerId === null || gate.blockerId === itemId);
}

export function vibeItemHoldsAgentSlot(status: VibeItemStatus): boolean {
  return status === "working" || status === "reviewing" || status === "merging";
}

/** True when a board has at least one workflow file or a non-empty custom deploy prompt. */
export function hasVibeDeployConfig(board: {
  readonly deployWorkflowFiles?: ReadonlyArray<string> | null | undefined;
  readonly deployPrompt?: string | null | undefined;
}): boolean {
  const hasFiles = (board.deployWorkflowFiles ?? []).some((file) => file.trim().length > 0);
  const hasPrompt = typeof board.deployPrompt === "string" && board.deployPrompt.trim().length > 0;
  return hasFiles || hasPrompt;
}

function containsControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates and normalizes a single repo-relative deploy workflow file path.
 * Rejects empty strings, control characters, backticks, absolute paths, drive letters, and `..` traversal segments.
 */
export function validateVibeDeployWorkflowPath(
  raw: string,
):
  | { readonly ok: true; readonly normalized: VibeDeployWorkflowFile }
  | { readonly ok: false; readonly detail: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, detail: "Workflow file path cannot be empty." };
  }
  if (containsControlChar(trimmed)) {
    return {
      ok: false,
      detail: "Workflow file path cannot contain control characters or newlines.",
    };
  }
  if (trimmed.includes("`")) {
    return {
      ok: false,
      detail: "Workflow file path cannot contain backticks.",
    };
  }
  const slashed = trimmed.replaceAll("\\", "/");
  if (slashed.startsWith("/") || /^[a-zA-Z]:/u.test(slashed)) {
    return {
      ok: false,
      detail: `Workflow file path "${trimmed}" must be relative to the repository root.`,
    };
  }
  const stripped = slashed.replace(/^(?:\.\/)+/u, "").replace(/\/+$/u, "");
  if (stripped.length === 0) {
    return { ok: false, detail: `Workflow file path "${trimmed}" must point to a file.` };
  }
  const segments = stripped.split("/").filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.length === 0 || segments.some((segment) => segment === "..")) {
    return {
      ok: false,
      detail: `Workflow file path "${trimmed}" cannot escape the repository root with "..".`,
    };
  }
  const normalized = segments.join("/");
  if (normalized.length > VIBE_DEPLOY_WORKFLOW_FILE_MAX_LENGTH) {
    return {
      ok: false,
      detail: `Workflow file path "${normalized.slice(0, 64)}…" exceeds the ${VIBE_DEPLOY_WORKFLOW_FILE_MAX_LENGTH}-character limit.`,
    };
  }
  return { ok: true, normalized: normalized as VibeDeployWorkflowFile };
}

/** Validates, normalizes, deduplicates, and bounds a list of deploy workflow file paths. */
export function normalizeVibeDeployWorkflowFiles(
  files: ReadonlyArray<string>,
):
  | { readonly ok: true; readonly files: ReadonlyArray<VibeDeployWorkflowFile> }
  | { readonly ok: false; readonly detail: string } {
  const seen = new Set<string>();
  const normalized: Array<VibeDeployWorkflowFile> = [];
  for (const raw of files) {
    const checked = validateVibeDeployWorkflowPath(raw);
    if (!checked.ok) return checked;
    if (seen.has(checked.normalized)) continue;
    seen.add(checked.normalized);
    normalized.push(checked.normalized);
    if (normalized.length > VIBE_MAX_DEPLOY_WORKFLOW_FILES) {
      return {
        ok: false,
        detail: `At most ${VIBE_MAX_DEPLOY_WORKFLOW_FILES} deploy workflow files are allowed.`,
      };
    }
  }
  return { ok: true, files: normalized };
}
