import { describe, expect, it } from "vite-plus/test";

import {
  actionApprovalAnswerFromUnknown,
  actionApprovalFingerprint,
  isActionApprovalRequestId,
  isActionApprovalResponseMessageId,
} from "./actionApproval.ts";

describe("durable action approvals", () => {
  it("recognizes only the reserved request namespace", () => {
    expect(isActionApprovalRequestId("action-approval:abc")).toBe(true);
    expect(isActionApprovalRequestId("provider-user-input:abc")).toBe(false);
    expect(isActionApprovalRequestId("action-approval-response:action-approval:abc")).toBe(false);
  });

  it("recognizes the answer turn's message without mistaking the request for it", () => {
    expect(isActionApprovalResponseMessageId("action-approval-response:action-approval:abc")).toBe(
      true,
    );
    expect(isActionApprovalResponseMessageId("action-approval:abc")).toBe(false);
  });

  it("distinguishes approval, corrections, and cancellation", () => {
    expect(actionApprovalAnswerFromUnknown({ t3_action_approval: "Approve" })).toEqual({
      status: "approved",
    });
    expect(actionApprovalAnswerFromUnknown({ t3_action_approval: "Deny" })).toEqual({
      status: "cancelled",
    });
    expect(
      actionApprovalAnswerFromUnknown({
        t3_action_approval: "Use the work account instead.",
      }),
    ).toEqual({
      status: "changes_requested",
      feedback: "Use the work account instead.",
    });
    expect(actionApprovalAnswerFromUnknown({})).toEqual({ status: "cancelled" });
  });

  it("fingerprints a proposal so identical retries reuse one request", () => {
    expect(
      actionApprovalFingerprint({
        actionKind: "send_email",
        summary: "Send email to pat@example.com",
        preview: "Hello",
      }),
    ).toBe("send_email\nSend email to pat@example.com\nHello");
  });
});
