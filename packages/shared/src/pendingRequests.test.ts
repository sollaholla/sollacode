import { describe, expect, it } from "vite-plus/test";

import {
  isStaleApprovalFailureDetail,
  isStalePendingRequestFailureDetail,
  isStaleUserInputFailureDetail,
  isUnknownPendingApprovalDetail,
  isUnknownPendingUserInputDetail,
} from "./pendingRequests.ts";

describe("pendingRequests stale failure classification", () => {
  it("recognizes provider-unknown and stale approval failure details case-insensitively", () => {
    expect(isUnknownPendingApprovalDetail("Unknown pending approval request: req-1")).toBe(true);
    expect(isUnknownPendingApprovalDetail("Unknown pending Codex approval request: req-1")).toBe(
      true,
    );
    expect(isUnknownPendingApprovalDetail("Unknown pending permission request: req-1")).toBe(true);
    expect(isUnknownPendingApprovalDetail("Stale pending approval request: req-1")).toBe(false);
    expect(isStaleApprovalFailureDetail("Stale pending approval request: req-1")).toBe(true);
    expect(isStaleApprovalFailureDetail("Network timeout")).toBe(false);
    expect(isStaleApprovalFailureDetail(null)).toBe(false);
  });

  it("recognizes provider-unknown and stale user-input failure details", () => {
    expect(isUnknownPendingUserInputDetail("Unknown pending user-input request: req-2")).toBe(true);
    expect(isUnknownPendingUserInputDetail("Unknown pending user input request: req-2")).toBe(true);
    expect(isUnknownPendingUserInputDetail("Unknown pending Codex user input request: req-2")).toBe(
      true,
    );
    expect(isUnknownPendingUserInputDetail("Stale pending user-input request: req-2")).toBe(false);
    expect(isStaleUserInputFailureDetail("Stale pending user-input request: req-2")).toBe(true);
    expect(
      isStaleUserInputFailureDetail("No active provider session is bound to this thread"),
    ).toBe(true);
  });

  it("supports opting out of unbound-session classification when needed", () => {
    expect(
      isStalePendingRequestFailureDetail("No active provider session is bound to this thread"),
    ).toBe(true);
    expect(
      isStalePendingRequestFailureDetail("No active provider session is bound to this thread", {
        includeUnboundSession: false,
      }),
    ).toBe(false);
    expect(
      isStalePendingRequestFailureDetail("Unknown pending permission request: req-3", {
        includeUnboundSession: false,
      }),
    ).toBe(true);
  });
});
