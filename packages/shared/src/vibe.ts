import {
  VIBE_GRADES,
  type VibeDisciplineGrade,
  type VibeGrade,
  type VibeItemStatus,
} from "@t3tools/contracts";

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
export function vibeItemHoldsAgentSlot(status: VibeItemStatus): boolean {
  return status === "working" || status === "reviewing" || status === "merging";
}
