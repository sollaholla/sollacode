import { describe, expect, it } from "vite-plus/test";
import { REVIEWER_POLICY, reviewerTools } from "./reviewerPolicy.ts";

describe("reviewerPolicy", () => {
  it("keeps the scoped Solla MCP tool allowlist and disposable-worktree policy", () => {
    expect(reviewerTools).toEqual([
      "thread_history_query",
      "thread_artifact",
      "vibe_ci_receipts",
      "vibe_report_progress",
      "vibe_submit_review",
      "vibe_verification",
    ]);
    expect(REVIEWER_POLICY).toContain("disposable review worktree");
    expect(REVIEWER_POLICY).toContain("Never control the desktop");
    expect(REVIEWER_POLICY).toContain("Never claim unrun tests passed");
  });
});
