import { ApprovalRequestId } from "@t3tools/contracts";
import {
  buildResponseApprovalQuestion,
  responseApprovalRequestId,
} from "@t3tools/shared/responseApprovalPrompt";
import { describe, expect, it } from "vite-plus/test";

import { newResponseApprovalNotices } from "./useResponseApprovalNotice";

describe("newResponseApprovalNotices", () => {
  it("creates notices with thread title and captured context, skipping already-seen request IDs", () => {
    const prompt = {
      messageId: "assistant:msg-1",
      question: "Which do you want?",
      context: "Draft one or draft two.\n\nWhich do you want?",
    };
    const requestId = ApprovalRequestId.make(responseApprovalRequestId(prompt.messageId));
    const pending = [
      {
        requestId,
        createdAt: "2026-11-25T18:00:00.000Z",
        turnId: null,
        questions: [buildResponseApprovalQuestion(prompt)],
        responseApproval: prompt,
      },
    ];

    const first = newResponseApprovalNotices(pending, new Set(), "Acme");
    expect(first).toEqual([
      {
        requestId,
        title: "Acme — Waiting for approval",
        body: prompt.context,
        summary: prompt.question,
        context: prompt.context,
      },
    ]);

    expect(newResponseApprovalNotices(pending, new Set([requestId]), "Acme")).toEqual([]);
  });
});
