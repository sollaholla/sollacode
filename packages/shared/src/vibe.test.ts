import { describe, expect, it } from "vite-plus/test";

import {
  hasVibeDeployConfig,
  isVibeItemInShippedArchive,
  lowestVibeGrade,
  normalizeVibeDeployWorkflowFiles,
  validateVibeDeployWorkflowPath,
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
  it("shows merging in done and keeps needs-you separate", () => {
    expect(vibeColumnForStatus("merging")).toBe("done");
    expect(vibeColumnForStatus("reviewing")).toBe("in-review");
    expect(vibeColumnForStatus("needs-you")).toBe("needs-you");
    expect(vibeColumnForStatus("queued")).toBe("queue");
  });

  it("archives only done worktree items as shipped", () => {
    expect(isVibeItemInShippedArchive({ status: "done", workspaceKind: "worktree" })).toBe(true);
    expect(isVibeItemInShippedArchive({ status: "done", workspaceKind: "folder" })).toBe(false);
    expect(isVibeItemInShippedArchive({ status: "done", workspaceKind: null })).toBe(false);
    expect(isVibeItemInShippedArchive({ status: "merging", workspaceKind: "worktree" })).toBe(
      false,
    );
    expect(
      isVibeItemInShippedArchive({ status: "ready-to-release", workspaceKind: "worktree" }),
    ).toBe(false);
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

describe("vibe deploy helpers", () => {
  it("detects when deploy config is present or empty", () => {
    expect(hasVibeDeployConfig({})).toBe(false);
    expect(hasVibeDeployConfig({ deployWorkflowFiles: [], deployPrompt: "   " })).toBe(false);
    expect(hasVibeDeployConfig({ deployWorkflowFiles: ["scripts/deploy.sh"] })).toBe(true);
    expect(hasVibeDeployConfig({ deployPrompt: "Deploy to prod" })).toBe(true);
  });

  it("normalizes valid repo-relative workflow paths and rejects traversal, absolute, control chars, and backticks", () => {
    expect(validateVibeDeployWorkflowPath("./.github\\workflows/deploy.yml")).toEqual({
      ok: true,
      normalized: ".github/workflows/deploy.yml",
    });
    expect(validateVibeDeployWorkflowPath("")).toMatchObject({ ok: false });
    expect(validateVibeDeployWorkflowPath("../secrets.sh")).toMatchObject({ ok: false });
    expect(validateVibeDeployWorkflowPath("scripts/../../etc/passwd")).toMatchObject({ ok: false });
    expect(validateVibeDeployWorkflowPath("/etc/passwd")).toMatchObject({ ok: false });
    expect(validateVibeDeployWorkflowPath("C:/Windows/deploy.bat")).toMatchObject({ ok: false });
    expect(validateVibeDeployWorkflowPath("scripts/deploy\nrm -rf /")).toMatchObject({
      ok: false,
    });
    expect(validateVibeDeployWorkflowPath("scripts/deploy\0.sh")).toMatchObject({ ok: false });
    expect(validateVibeDeployWorkflowPath("scripts/`whoami`.sh")).toMatchObject({ ok: false });
  });

  it("deduplicates, preserves order, and enforces max workflow file count", () => {
    expect(
      normalizeVibeDeployWorkflowFiles(["./scripts/a.sh", "scripts/b.sh", "scripts/a.sh"]),
    ).toEqual({
      ok: true,
      files: ["scripts/a.sh", "scripts/b.sh"],
    });
    const tooMany = Array.from({ length: 17 }, (_, i) => `scripts/step-${i}.sh`);
    expect(normalizeVibeDeployWorkflowFiles(tooMany)).toMatchObject({ ok: false });
  });
});
