import { expect, it } from "vite-plus/test";
import { matchingDecision } from "./decisionHistory.ts";
import { withVibeWorkerQuestionGuidance } from "./vibePrompts.ts";
import { vibeQuestionDecision } from "./questionPolicy.ts";

const scope = { target: "candidate A", revision: "abc123" };
const requestId = "user-question:example";
function fixture(question: string, answer = "Table") {
  const questions = [
    {
      question,
      id: "format",
      header: "Choice",
      multiSelect: false,
      options: [{ label: "Table", description: "Compare rows" }],
    },
  ];
  const payload = { requestId, questions, decisionScope: scope };
  const open = { kind: "user-input.requested", payload };
  const resolved = {
    kind: "user-input.resolved",
    payload: { requestId, answers: { format: answer } },
  };
  return { questions, payload, open, resolved };
}
it("carries complete scoped choices and pending state across retries and handoffs only when enabled", () => {
  const { open, resolved, payload } = fixture("Which report format?");
  const thread = {
    id: "vibe-item:sample:builder",
    worktreePath: null,
    activities: [open, resolved],
  };
  expect(vibeQuestionDecision(payload).kind).toBe("owner");
  for (const text of ["Resume after restart", "Review feedback", "Provider handoff"]) {
    const prompt = withVibeWorkerQuestionGuidance(text, thread, true);
    expect(prompt).toContain("candidate A");
    expect(prompt).toContain("abc123");
    expect(prompt).toContain("Table");
    expect(withVibeWorkerQuestionGuidance(text, thread, false)).toBe(text);
    expect(withVibeWorkerQuestionGuidance(text, { ...thread, activities: [open] }, true)).toContain(
      "pending, wait",
    );
  }
});
it.each([
  "Publish this?",
  "Change live pin?",
  "Migrate data?",
  "Delete records?",
  "Send this?",
  "Credentials?",
  "Human signoff?",
  "Stop work?",
  "Approve the plan?",
])("never replays %s", (question) => {
  const { open, resolved, questions } = fixture(question);
  expect(matchingDecision([open, resolved], questions, scope)).toBeNull();
});
it("rejects auto answers, changed options, unscoped, missing and free text answers", () => {
  const { open, resolved, questions } = fixture("Which report format?");
  expect(
    matchingDecision(
      [open, resolved, { kind: "user-input.auto-answered", payload: { requestId } }],
      questions,
      scope,
    ),
  ).toBeNull();
  expect(
    matchingDecision(
      [open, resolved],
      questions.map((q) => ({ ...q, options: [] })),
      scope,
    ),
  ).toBeNull();
  expect(matchingDecision([open, resolved], questions)).toBeNull();
  for (const answer of ["", "other"]) {
    const data = fixture("Which report format?", answer);
    expect(matchingDecision([data.open, data.resolved], questions, scope)).toBeNull();
  }
});

it("keeps an explicit stop in effect when a question is retried", () => {
  const { open, resolved, questions } = fixture("Continue preparing?", "Stop");
  expect(matchingDecision([open, resolved], questions, scope)).toMatchObject({
    status: "answered",
    message: expect.stringContaining("Do not proceed"),
  });
});
