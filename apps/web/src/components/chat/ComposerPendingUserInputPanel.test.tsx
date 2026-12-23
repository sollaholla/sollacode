import { ApprovalRequestId, EnvironmentId } from "@t3tools/contracts";
import { PERSON_ONLY_QUESTION_REQUEST_ID_PREFIX } from "@t3tools/shared/userQuestionPrompt";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";

describe("ComposerPendingUserInputPanel", () => {
  it("describes the scope of the question preference on a regular question", () => {
    const markup = renderToStaticMarkup(
      <ComposerPendingUserInputPanel
        askFewerQuestionsAvailable
        pendingUserInputs={[
          {
            requestId: ApprovalRequestId.make("question-1"),
            createdAt: "2026-08-21T22:45:52.000Z",
            turnId: null,
            questions: [
              {
                id: "theme",
                header: "Theme",
                question: "Which theme?",
                options: [],
                multiSelect: false,
              },
            ],
          },
        ]}
        respondingRequestIds={[]}
        answers={{}}
        questionIndex={0}
        onToggleOption={vi.fn()}
        onAdvance={vi.fn()}
        environmentId={EnvironmentId.make("environment-1")}
        onRespond={vi.fn()}
      />,
    );
    expect(markup).toContain('aria-label="Ask fewer questions"');
    expect(markup).toContain('aria-describedby="pending-user-input-ask-fewer-hint"');
    expect(markup).toContain("Required approvals still apply");
  });

  it("says when a question is for the person only", () => {
    const markupFor = (requestId: string) =>
      renderToStaticMarkup(
        <ComposerPendingUserInputPanel
          pendingUserInputs={[
            {
              requestId: ApprovalRequestId.make(requestId),
              createdAt: "2026-08-21T22:45:52.000Z",
              turnId: null,
              questions: [
                {
                  id: "delete",
                  header: "Delete",
                  question: "Delete the old database?",
                  options: [],
                  multiSelect: false,
                },
              ],
            },
          ]}
          respondingRequestIds={[]}
          answers={{}}
          questionIndex={0}
          onToggleOption={vi.fn()}
          onAdvance={vi.fn()}
          environmentId={EnvironmentId.make("environment-1")}
          onRespond={vi.fn()}
        />,
      );
    expect(markupFor(`${PERSON_ONLY_QUESTION_REQUEST_ID_PREFIX}1`)).toContain(
      "Only you can answer this.",
    );
    expect(markupFor("user-question:1")).not.toContain("Only you can answer this.");
  });

  it("renders the action approval as a phone-safe in-chat button", () => {
    const markup = renderToStaticMarkup(
      <ComposerPendingUserInputPanel
        askFewerQuestionsAvailable
        pendingUserInputs={[
          {
            requestId: ApprovalRequestId.make("action-approval-1"),
            createdAt: "2026-08-21T22:45:52.000Z",
            turnId: null,
            questions: [
              {
                id: "t3_action_approval",
                header: "Approval",
                question: `Review this proposed publish:\n\n${"https://example.com/very-long-path/".repeat(12)}`,
                options: [{ label: "Approve", description: "Select Approve." }],
                multiSelect: false,
              },
            ],
          },
        ]}
        respondingRequestIds={[]}
        answers={{}}
        questionIndex={0}
        onToggleOption={vi.fn()}
        onAdvance={vi.fn()}
        environmentId={EnvironmentId.make("environment-1")}
        onRespond={vi.fn()}
      />,
    );

    expect(markup).not.toContain("Ask fewer questions");
    expect(markup).toContain("Action approval");
    expect(markup).toContain(">Approve</span>");
    expect(markup).toContain("overflow-x-hidden");
    expect(markup).toContain("overflow-wrap:anywhere");
    expect(markup).toContain('type="button"');
  });

  const credentialPanel = (mode: "password" | "code" | "person" | "manual") =>
    renderToStaticMarkup(
      <ComposerPendingUserInputPanel
        askFewerQuestionsAvailable
        pendingUserInputs={[
          {
            requestId: ApprovalRequestId.make("credential-request:1"),
            createdAt: "2026-11-03T10:00:00.000Z",
            turnId: null,
            credentialRequest:
              mode === "manual"
                ? { mode, origin: null, reason: "Please sign in to Acme billing" }
                : {
                    origin: "https://app.example.com",
                    mode,
                    reason: "Acme billing needs a login",
                    usernameHint: "work@example.com",
                  },
            questions: [
              {
                id: "t3_credential_request",
                header: "Sign-in needed",
                question: "The agent needs a login.",
                options:
                  mode === "person" || mode === "manual"
                    ? [
                        { label: "I've signed in", description: "Carry on." },
                        { label: "Not now", description: "Carry on without." },
                      ]
                    : [{ label: "Not now", description: "Carry on without." }],
                multiSelect: false,
              },
            ],
          },
        ]}
        respondingRequestIds={[]}
        answers={{}}
        questionIndex={0}
        onToggleOption={vi.fn()}
        onAdvance={vi.fn()}
        environmentId={EnvironmentId.make("environment-1")}
        onRespond={vi.fn()}
      />,
    );

  it("asks for a login under the tab's own site and offers to save it", () => {
    const markup = credentialPanel("password");
    expect(markup).toContain("app.example.com");
    expect(markup).toContain("The agent says: Acme billing needs a login");
    expect(markup).not.toContain("Ask fewer questions");
    expect(markup).toContain('type="password"');
    expect(markup).toContain("Username or email");
    expect(markup).toContain('value="work@example.com"');
    expect(markup).toContain("Save for app.example.com");
    expect(markup).toContain("Not now");
  });

  it("asks for only the code when a site wants one", () => {
    const markup = credentialPanel("code");
    expect(markup).toContain("PIN or code");
    expect(markup).not.toContain("Username or email");
  });

  it("sends the person to the page when there is nothing to type", () => {
    const markup = credentialPanel("person");
    expect(markup).toContain("Sign in on its browser tab");
    expect(markup).toContain("I&#x27;ve signed in");
    expect(markup).not.toContain('type="password"');
  });

  it("lets the person confirm a manual sign-in without opening a site or asking for a secret", () => {
    const markup = credentialPanel("manual");
    expect(markup).toContain("Open the service directly");
    expect(markup).toContain("Please sign in to Acme billing");
    expect(markup).toContain("I&#x27;ve signed in");
    expect(markup).not.toContain('type="password"');
    expect(markup).not.toContain("app.example.com");
  });

  it("shows and disables the response while provider resolution is pending", () => {
    const requestId = ApprovalRequestId.make("action-approval-resolving");
    const markup = renderToStaticMarkup(
      <ComposerPendingUserInputPanel
        pendingUserInputs={[
          {
            requestId,
            createdAt: "2026-08-21T22:45:52.000Z",
            turnId: null,
            questions: [
              {
                id: "t3_action_approval",
                header: "Approval",
                question: "Review this proposed publish.",
                options: [{ label: "Approve", description: "Select Approve." }],
                multiSelect: false,
              },
            ],
          },
        ]}
        respondingRequestIds={[requestId]}
        answers={{}}
        questionIndex={0}
        onToggleOption={vi.fn()}
        onAdvance={vi.fn()}
        environmentId={EnvironmentId.make("environment-1")}
        onRespond={vi.fn()}
      />,
    );

    expect(markup).toContain("Resolving…");
    expect(markup).toContain("disabled");
    expect(markup).toContain('aria-live="polite"');
  });

  it("renders auto-captured response approval prompts as Waiting for approval with full context", () => {
    const context = [
      "The remaining balance is the employer share.",
      "",
      "I'd send these two messages:",
      '1. "That makes sense"',
      '2. "Will the employer portion get caught up?"',
      "",
      "Which do you want?",
    ].join("\n");

    const markup = renderToStaticMarkup(
      <ComposerPendingUserInputPanel
        pendingUserInputs={[
          {
            requestId: ApprovalRequestId.make("response-approval:assistant:msg-1"),
            createdAt: "2026-11-25T18:00:00.000Z",
            turnId: null,
            responseApproval: {
              messageId: "assistant:msg-1",
              question: "Which do you want?",
              context,
            },
            questions: [
              {
                id: "t3_response_approval",
                header: "Waiting for approval",
                question: context,
                options: [
                  { label: "Approve", description: "Approve and let the agent proceed." },
                  { label: "Dismiss", description: "Dismiss this card without sending a reply." },
                ],
                multiSelect: false,
              },
            ],
          },
        ]}
        respondingRequestIds={[]}
        answers={{}}
        questionIndex={0}
        onToggleOption={vi.fn()}
        onAdvance={vi.fn()}
        environmentId={EnvironmentId.make("environment-1")}
        onRespond={vi.fn()}
        askFewerQuestionsAvailable
      />,
    );

    expect(markup).toContain("Waiting for approval");
    expect(markup).toContain("The remaining balance is the employer share.");
    expect(markup).toContain("Which do you want?");
    expect(markup).toContain(">Approve</span>");
    expect(markup).toContain(">Dismiss</span>");
    expect(markup).toContain('data-chat-composer-scroll-container="true"');
    expect(markup).not.toContain("Ask fewer questions");
  });

  it("formats Markdown in response approval cards and questions without exposing raw link URLs", () => {
    const markdownContext = [
      "### Verification",
      "- **Tests:** `pnpm exec vp test run` across [notes.md](file:///Users/me/project/notes.md)",
      "",
      "Ready to deploy?",
    ].join("\n");

    const markup = renderToStaticMarkup(
      <ComposerPendingUserInputPanel
        pendingUserInputs={[
          {
            requestId: ApprovalRequestId.make("response-approval:assistant:msg-md"),
            createdAt: "2026-11-30T23:00:00.000Z",
            turnId: null,
            responseApproval: {
              messageId: "assistant:msg-md",
              question: "Ready to deploy?",
              context: markdownContext,
            },
            questions: [
              {
                id: "t3_response_approval",
                header: "Waiting for approval",
                question: markdownContext,
                options: [
                  { label: "Approve", description: "Approve and let the agent proceed." },
                  { label: "Dismiss", description: "Dismiss this card without sending a reply." },
                ],
                multiSelect: false,
              },
            ],
          },
        ]}
        respondingRequestIds={[]}
        answers={{}}
        questionIndex={0}
        onToggleOption={vi.fn()}
        onAdvance={vi.fn()}
        environmentId={EnvironmentId.make("environment-1")}
        onRespond={vi.fn()}
      />,
    );

    expect(markup).toContain("<h3>Verification</h3>");
    expect(markup).toContain("<strong>Tests:</strong>");
    expect(markup).toContain("<code>pnpm exec vp test run</code>");
    expect(markup).toContain("notes.md</span>");
    expect(markup).not.toContain("file:///Users/me/project/notes.md");
    expect(markup).not.toContain("### Verification");
  });
});
