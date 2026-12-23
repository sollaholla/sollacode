import { EventId, type OrchestrationThreadActivity } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { deriveWorkLogEntries } from "./workLogDerivation.ts";

const questions = [
  {
    id: "target",
    header: "Target",
    question: "Which target ships first?",
    options: [
      { label: "Staging (Recommended)", description: "Safe" },
      { label: "Production", description: "Live" },
    ],
    multiSelect: false,
  },
  {
    id: "checks",
    header: "Checks",
    question: "Which checks run?",
    options: [
      { label: "Lint", description: "" },
      { label: "Tests", description: "" },
    ],
    multiSelect: true,
  },
];

let sequence = 0;
const activity = (kind: string, payload: unknown): OrchestrationThreadActivity => ({
  id: EventId.make(`activity-${++sequence}`),
  tone: "info",
  kind,
  summary: "Answered by Agent mode",
  payload,
  turnId: null,
  createdAt: "2026-01-01T00:00:00.000Z",
});
const answered = (requestId: string) =>
  activity("user-input.auto-answered", {
    requestId,
    detail: "Staging (Recommended), Lint, Tests",
    questions,
    answers: { target: "Staging (Recommended)", checks: ["Lint", "Tests"] },
  });

describe("automatic answers", () => {
  it("shows each question with what was chosen, and keeps the card so it can be changed", () => {
    const [entry, ...rest] = deriveWorkLogEntries([
      activity("user-input.resolved", { requestId: "one" }),
      answered("one"),
    ]);
    expect(rest).toEqual([]);
    expect(entry?.label).toBe("Answered automatically");
    expect(entry?.automaticAnswer).toEqual({
      requestId: "one",
      answered: [
        { id: "target", question: "Which target ships first?", answer: "Staging (Recommended)" },
        { id: "checks", question: "Which checks run?", answer: "Lint, Tests" },
      ],
      questions,
      changed: false,
    });
  });

  it("marks only the answer the person changed, without a row for the change", () => {
    const entries = deriveWorkLogEntries([
      answered("one"),
      answered("two"),
      activity("user-input.answer-changed", { requestId: "two", messageId: "message-1" }),
    ]);
    expect(
      entries.map(({ automaticAnswer }) => [automaticAnswer?.requestId, automaticAnswer?.changed]),
    ).toEqual([
      ["one", false],
      ["two", true],
    ]);
  });

  it("shows a record without its questions as one that can't be changed, addresses hidden", () => {
    const [entry] = deriveWorkLogEntries([
      activity("user-input.auto-answered", {
        requestId: "old",
        question: "Write to work@example.com?",
        detail: "Yes",
      }),
    ]);
    expect(entry?.automaticAnswer).toEqual({
      requestId: "old",
      answered: [{ id: "old", question: "Write to [email hidden]?", answer: "Yes" }],
      questions: null,
      changed: false,
    });
  });
});
