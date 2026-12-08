import { describe, expect, it } from "vite-plus/test";

import { SHARED_DIFF_CONTRAST_UNSAFE_CSS } from "./styles";

describe("SHARED_DIFF_CONTRAST_UNSAFE_CSS", () => {
  it("overrides addition, deletion, and modified base tokens with AA foreground variables", () => {
    expect(SHARED_DIFF_CONTRAST_UNSAFE_CSS).toContain(
      "--diffs-addition-base: var(--success-foreground) !important;",
    );
    expect(SHARED_DIFF_CONTRAST_UNSAFE_CSS).toContain(
      "--diffs-deletion-base: var(--destructive-foreground) !important;",
    );
    expect(SHARED_DIFF_CONTRAST_UNSAFE_CSS).toContain(
      "--diffs-modified-base: var(--info-foreground) !important;",
    );
  });
});
