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
import {
  ASK_FEWER_QUESTIONS_NOTE,
  VIBE_WORKTREE_QUESTION_NOTE,
  USER_INPUT_RESPONSE_ID_PREFIX,
  parseUserInputResponseMessage,
} from "@t3tools/shared/userMessagePresentation";
import { describe, expect, it } from "vite-plus/test";

import {
  credentialRequestContinuationMessage,
  findDurableResponseApprovalPrompt,
  findOpenResponseApprovalRequestIds,
  responseApprovalAnswerFromUnknown,
  responseApprovalContinuationMessage,
  unroutableUserInputMessage,
} from "./ProviderCommandReactor.logic.ts";

describe("unroutableUserInputMessage", () => {
  it.each([VIBE_WORKTREE_QUESTION_NOTE, ASK_FEWER_QUESTIONS_NOTE])(
    "separates multi-select instructions from fallback selections (%#)",
    (note) => {
      const choices = ["Red", "Blue", note];
      const text = unroutableUserInputMessage({
        answers: { "Which colors?": choices, "Other?": "No" },
      });
      const parsed = parseUserInputResponseMessage(`${USER_INPUT_RESPONSE_ID_PREFIX}sample`, text);
      expect(parsed?.preferFewerQuestions).toBe(true);
      expect(parsed?.sections.map(({ question, answer }) => [question, answer])).toEqual([
        ["Which colors?", '["Red","Blue"]'],
        ["Other?", "No"],
      ]);
      expect(choices).toEqual(["Red", "Blue", note]);
      expect(text.endsWith(`\n\n${note}`)).toBe(true);
    },
  );

  it("leaves ordinary selections intact", () => {
    const text = unroutableUserInputMessage({ answers: { "Which colors?": ["Red", "Blue"] } });
    const parsed = parseUserInputResponseMessage(`${USER_INPUT_RESPONSE_ID_PREFIX}sample`, text);
    expect(parsed?.preferFewerQuestions).toBe(false);
    expect(parsed?.sections[0]?.answer).toBe('["Red","Blue"]');
  });
});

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
