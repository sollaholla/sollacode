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
  LEGACY_VIBE_WORKTREE_QUESTION_NOTE,
  VIBE_WORKTREE_QUESTION_NOTE,
  USER_INPUT_RESPONSE_ID_PREFIX,
  parseUserInputResponseMessage,
} from "@t3tools/shared/userMessagePresentation";
import { MessageId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildChatReplyUserInputAnswers,
  credentialRequestContinuationMessage,
  findDurableResponseApprovalPrompt,
  findOpenChatReplyUserInputRequests,
  findOpenResponseApprovalRequestIds,
  heldMessageReleaseKind,
  isUserInputContinuationMessageId,
  responseApprovalAnswerFromUnknown,
  responseApprovalContinuationMessage,
  unroutableUserInputMessage,
} from "./ProviderCommandReactor.logic.ts";

describe("unroutableUserInputMessage", () => {
  // An older web bundle can still send the legacy Vibe footer.
  it.each([
    VIBE_WORKTREE_QUESTION_NOTE,
    LEGACY_VIBE_WORKTREE_QUESTION_NOTE,
    ASK_FEWER_QUESTIONS_NOTE,
  ])("separates multi-select instructions from fallback selections (%#)", (note) => {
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
  });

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

  it("tracks durable and provider question cards superseded by direct chat replies while excluding sensitive approvals and credentials", () => {
    const mixed = [
      ...activities,
      {
        kind: "user-input.requested",
        payload: {
          requestId: "user-question:q-1",
          questions: [
            { id: "choice", header: "Choice", question: "Use option A or B?", options: [] },
          ],
        },
      },
      {
        kind: "user-input.requested",
        payload: {
          requestId: "antigravity:inst-1:100:1",
          questions: [{ id: "env", header: "Target", question: "Ship to staging?", options: [] }],
        },
      },
      {
        kind: "user-input.requested",
        payload: {
          requestId: "credential-request:cred-1",
          questions: [],
        },
      },
      {
        kind: "user-input.requested",
        payload: {
          requestId: "contact-change:contact-1",
          questions: [],
        },
      },
      {
        kind: "user-input.requested",
        payload: {
          requestId: "antigravity:inst-1:90:0",
          questions: [{ id: "old", header: "Old", question: "Old?", options: [] }],
        },
      },
      {
        kind: "provider.user-input.respond.failed",
        payload: {
          requestId: "antigravity:inst-1:90:0",
          detail: "Unknown pending user-input request: antigravity:inst-1:90:0",
        },
      },
    ];
    const open = findOpenChatReplyUserInputRequests(mixed);
    expect(open).toEqual([
      {
        requestId: "response-approval:assistant:msg-2",
        kind: "response-approval",
        questionIds: [],
      },
      {
        requestId: "user-question:q-1",
        kind: "durable-question",
        questionIds: ["choice"],
      },
      {
        requestId: "antigravity:inst-1:100:1",
        kind: "provider-question",
        questionIds: ["env"],
      },
    ]);
    expect(buildChatReplyUserInputAnswers(open[0]!, "Go ahead")).toEqual({
      [RESPONSE_APPROVAL_QUESTION_ID]: "Go ahead",
    });
    expect(buildChatReplyUserInputAnswers(open[1]!, "Option A")).toEqual({
      choice: "Option A",
    });
    expect(buildChatReplyUserInputAnswers(open[2]!, "Yes, staging")).toEqual({
      env: "Yes, staging",
    });
    expect(isUserInputContinuationMessageId("user-question-response:user-question:q-1")).toBe(true);
    expect(isUserInputContinuationMessageId("user-input-response:req-1")).toBe(true);
    expect(isUserInputContinuationMessageId("response-approval-response:req-1")).toBe(true);
    expect(isUserInputContinuationMessageId("action-approval-response:req-1")).toBe(true);
    expect(isUserInputContinuationMessageId("vibe-steer:item-1:abc")).toBe(false);
    expect(isUserInputContinuationMessageId("user-msg-1")).toBe(false);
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

describe("heldMessageReleaseKind", () => {
  const ordinary = { id: MessageId.make("sent"), role: "user" as const };
  const held = {
    id: MessageId.make("held-user-message:one"),
    role: "user" as const,
    queueState: "queued" as const,
  };

  it("releases a held message on any trigger while it is queued", () => {
    expect(heldMessageReleaseKind(held, "thread.session-set")).toBe("held");
    expect(heldMessageReleaseKind(held, "thread.activity-appended")).toBe("held");
    expect(heldMessageReleaseKind({ ...held, queueState: "removed" }, "thread.session-set")).toBe(
      null,
    );
  });

  it("releases an ordinary message only when the session changes", () => {
    expect(heldMessageReleaseKind(ordinary, "thread.session-set")).toBe("behind-turn");
    expect(heldMessageReleaseKind(ordinary, "thread.activity-appended")).toBe(null);
  });

  it("leaves replies and automatic messages alone", () => {
    for (const message of [
      { ...ordinary, role: "assistant" as const },
      { ...ordinary, inputOrigin: "agent-loop" as const },
      { ...ordinary, queueState: "removed" as const },
    ])
      expect(heldMessageReleaseKind(message, "thread.session-set")).toBe(null);
  });
});
