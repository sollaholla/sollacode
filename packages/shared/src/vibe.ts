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
