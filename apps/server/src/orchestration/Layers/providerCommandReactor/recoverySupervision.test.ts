import { formatVibeChatInactiveDetail } from "@t3tools/shared/vibe";
import { describe, expect, it } from "vite-plus/test";

import { isNonRetryableVibeOwnershipFailure } from "./recoverySupervision.ts";

describe("isNonRetryableVibeOwnershipFailure", () => {
  it("never retries a Vibe chat the board has no work for", () => {
    for (const remedy of ["retry", "wait", "ended"] as const) {
      const issue = formatVibeChatInactiveDetail(remedy, "Explanation.");
      expect(
        isNonRetryableVibeOwnershipFailure(
          `Provider validation failed in ProviderService.startSession: ${issue}`,
        ),
      ).toBe(true);
    }
  });

  it("keeps the existing ownership refusals terminal and leaves other failures retryable", () => {
    expect(
      isNonRetryableVibeOwnershipFailure(
        "Provider validation failed in ProviderService.startSession: Cannot verify Vibe process ownership.",
      ),
    ).toBe(true);
    expect(
      isNonRetryableVibeOwnershipFailure(
        "Provider validation failed in ProviderService.sendTurn: Cannot verify Vibe job recovery.",
      ),
    ).toBe(true);
    expect(isNonRetryableVibeOwnershipFailure("codex adapter thread is closed")).toBe(false);
  });
});
