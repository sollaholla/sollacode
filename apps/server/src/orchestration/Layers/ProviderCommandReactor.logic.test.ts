import {
  CREDENTIAL_REQUEST_QUESTION_ID,
  CREDENTIAL_SIGNED_IN_CHOICE,
  credentialProvidedAnswers,
  credentialUsernameAnswers,
} from "@t3tools/shared/credentialRequest";
import {
  RESPONSE_APPROVAL_APPROVE_CHOICE,
  RESPONSE_APPROVAL_DISMISS_CHOICE,
  RESPONSE_APPROVAL_QUESTION_ID,
} from "@t3tools/shared/responseApprovalPrompt";
import { describe, expect, it } from "vite-plus/test";

import {
  credentialRequestContinuationMessage,
  findDurableResponseApprovalPrompt,
  findOpenResponseApprovalRequestIds,
  responseApprovalAnswerFromUnknown,
  responseApprovalContinuationMessage,
} from "./ProviderCommandReactor.logic.ts";

const usernameRequest = {
  kind: "user-input.requested",
  payload: {
    requestId: "credential-request:1",
    credentialRequest: {
      origin: "https://login.example.com",
      mode: "username",
      reason: "Acme asks for the user ID first",
    },
  },
};

describe("credentialRequestContinuationMessage", () => {
  it("has a protected username filled from the vault, never typed", () => {
    const message = credentialRequestContinuationMessage({
      requestId: "credential-request:1",
      activities: [usernameRequest],
      answers: credentialProvidedAnswers({ credentialId: "cred-1", saved: false }),
    });
    expect(message).toContain('preview_fill_credential using credentialId "cred-1"');
    expect(message).toContain("you never see it");
  });

  it("passes an unprotected username on as the person wrote it", () => {
    const message = credentialRequestContinuationMessage({
      requestId: "credential-request:1",
      activities: [usernameRequest],
      answers: credentialUsernameAnswers("ada@example.com"),
    });
    expect(message).toContain("is: ada@example.com");
    expect(message).toContain("preview_request_credentials");
  });

  it("resumes after a manual sign-in without assuming a browser tab", () => {
    const message = credentialRequestContinuationMessage({
      requestId: "credential-request:1",
      activities: [
        {
          kind: "user-input.requested",
          payload: {
            requestId: "credential-request:1",
            credentialRequest: { origin: null, mode: "manual", reason: "Please sign in" },
          },
        },
      ],
      answers: { [CREDENTIAL_REQUEST_QUESTION_ID]: CREDENTIAL_SIGNED_IN_CHOICE },
    });
    expect(message).toBe(
      "The user says they finished signing in. Continue the work that needed their sign-in.",
    );
  });
});

describe("responseApproval helpers", () => {
  const prompt = {
    messageId: "assistant:msg-1",
    question: "Which do you want?",
    context: "Draft 1 or Draft 2.\n\nWhich do you want?",
  };
  const activities = [
    {
      kind: "user-input.requested",
      payload: {
        requestId: "response-approval:assistant:msg-1",
        responseApproval: prompt,
      },
    },
    {
      kind: "user-input.requested",
      payload: {
        requestId: "response-approval:assistant:msg-2",
        responseApproval: { ...prompt, messageId: "assistant:msg-2" },
      },
    },
    {
      kind: "user-input.resolved",
      payload: {
        requestId: "response-approval:assistant:msg-1",
      },
    },
    {
      kind: "user-input.requested",
      payload: {
        requestId: "action-approval:other-1",
      },
    },
  ];

  it("tracks open response-approval request IDs without sweeping unrelated approvals", () => {
    expect(findOpenResponseApprovalRequestIds(activities)).toEqual([
      "response-approval:assistant:msg-2",
    ]);
    expect(
      findDurableResponseApprovalPrompt(activities, "response-approval:assistant:msg-1"),
    ).toEqual(prompt);
  });

  it("formats approval and custom replies cleanly while distinguishing Dismiss", () => {
    const approved = responseApprovalAnswerFromUnknown({
      [RESPONSE_APPROVAL_QUESTION_ID]: RESPONSE_APPROVAL_APPROVE_CHOICE,
    });
    expect(approved).toEqual({ status: "approved" });
    if (approved.status !== "dismissed") {
      expect(responseApprovalContinuationMessage({ prompt, answer: approved })).toBe(
        "Approved — go ahead.",
      );
    }

    const reply = responseApprovalAnswerFromUnknown({
      [RESPONSE_APPROVAL_QUESTION_ID]: "Go with draft 2 and ask about timing.",
    });
    expect(reply).toEqual({ status: "reply", text: "Go with draft 2 and ask about timing." });
    if (reply.status !== "dismissed") {
      expect(responseApprovalContinuationMessage({ prompt, answer: reply })).toBe(
        "Go with draft 2 and ask about timing.",
      );
    }

    expect(
      responseApprovalAnswerFromUnknown({
        [RESPONSE_APPROVAL_QUESTION_ID]: RESPONSE_APPROVAL_DISMISS_CHOICE,
      }),
    ).toEqual({ status: "dismissed" });
  });
});
