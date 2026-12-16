import { describe, expect, it } from "vite-plus/test";
import * as reviewerPolicy from "./reviewerPolicy.ts";

describe("reviewerPolicy", () => {
  it("keeps the disposable-worktree and read-only workflow guardrails without a 6-tool allowlist", () => {
    expect("reviewerTools" in reviewerPolicy).toBe(false);
    expect(reviewerPolicy.REVIEWER_POLICY).toContain("disposable review worktree");
    expect(reviewerPolicy.REVIEWER_POLICY).toContain("Never control the desktop");
    expect(reviewerPolicy.REVIEWER_POLICY).toContain(
      "Only list and get are permitted for thread_artifact",
    );
    expect(reviewerPolicy.REVIEWER_POLICY).toContain("vibe_board is read-only inspection only");
    expect(reviewerPolicy.REVIEWER_POLICY).toContain("Never claim unrun tests passed");
  });
});
