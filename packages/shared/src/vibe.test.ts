import { describe, expect, it } from "vite-plus/test";

import {
  lowestVibeGrade,
  vibeColumnForStatus,
  vibeGradeMeetsTarget,
  vibeItemHoldsAgentSlot,
  vibeReviewPasses,
} from "./vibe.ts";

const graded = (...grades: Array<"A+" | "A" | "A-" | "B+" | "B" | "F">) =>
  grades.map((grade, index) => ({ discipline: `Discipline ${index}`, grade, findings: "" }));

describe("vibe grades", () => {
  it("treats the target and anything better as meeting it", () => {
    expect(vibeGradeMeetsTarget("A+", "A")).toBe(true);
    expect(vibeGradeMeetsTarget("A", "A")).toBe(true);
    expect(vibeGradeMeetsTarget("A-", "A")).toBe(false);
    expect(vibeGradeMeetsTarget("B", "B+")).toBe(false);
    expect(vibeGradeMeetsTarget("F", "F")).toBe(true);
  });

  it("passes a review only when every discipline meets the target", () => {
    expect(vibeReviewPasses(graded("A", "A+"), "A")).toBe(true);
    expect(vibeReviewPasses(graded("A", "A-"), "A")).toBe(false);
    expect(vibeReviewPasses(graded("B+", "A"), "B+")).toBe(true);
  });

  it("never passes a review with no grades", () => {
    expect(vibeReviewPasses([], "F")).toBe(false);
  });

  it("finds the worst grade", () => {
    expect(lowestVibeGrade(graded("A", "B", "A+"))).toBe("B");
    expect(lowestVibeGrade([])).toBeNull();
  });
});

describe("vibe columns", () => {
  it("shows merging with review and keeps needs-you separate", () => {
    expect(vibeColumnForStatus("merging")).toBe("in-review");
    expect(vibeColumnForStatus("reviewing")).toBe("in-review");
    expect(vibeColumnForStatus("needs-you")).toBe("needs-you");
    expect(vibeColumnForStatus("queued")).toBe("queue");
  });

  it("counts only active items against the agent limit", () => {
    expect(vibeItemHoldsAgentSlot("working")).toBe(true);
    expect(vibeItemHoldsAgentSlot("reviewing")).toBe(true);
    expect(vibeItemHoldsAgentSlot("merging")).toBe(true);
    expect(vibeItemHoldsAgentSlot("queued")).toBe(false);
    expect(vibeItemHoldsAgentSlot("needs-you")).toBe(false);
    expect(vibeItemHoldsAgentSlot("done")).toBe(false);
  });
});
