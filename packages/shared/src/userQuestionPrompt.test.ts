import { describe, expect, it } from "vite-plus/test";
import {
  formatUserQuestionContinuationMessage,
  isUserQuestionRequestId,
  isUserQuestionResponseMessageId,
  USER_QUESTION_REQUEST_ID_PREFIX,
  USER_QUESTION_RESPONSE_MESSAGE_ID_PREFIX,
} from "./userQuestionPrompt.ts";

describe("userQuestionPrompt", () => {
  it("recognizes user-question request and response message prefixes", () => {
    expect(isUserQuestionRequestId(`${USER_QUESTION_REQUEST_ID_PREFIX}abc`)).toBe(true);
    expect(isUserQuestionRequestId("action-approval:abc")).toBe(false);
    expect(isUserQuestionResponseMessageId(`${USER_QUESTION_RESPONSE_MESSAGE_ID_PREFIX}abc`)).toBe(
      true,
    );
    expect(isUserQuestionResponseMessageId("user-msg-1")).toBe(false);
  });

  it("formats single, multi-select, and free-text answers with question prompts", () => {
    const text = formatUserQuestionContinuationMessage({
      questions: [
        {
          id: "q1",
          header: "Question",
          question: "Which target should ship first?",
          options: [
            { label: "macOS", description: "" },
            { label: "Windows", description: "" },
          ],
          multiSelect: false,
        },
        {
          id: "q2",
          header: "Checks",
          question: "Which checks should run?",
          options: [
            { label: "Lint", description: "" },
            { label: "Tests", description: "" },
          ],
          multiSelect: true,
        },
        {
          id: "q3",
          header: "Note",
          question: "Any release note?",
          options: [],
          multiSelect: false,
        },
      ],
      answers: {
        q1: "macOS",
        q2: ["Lint", "Tests"],
        q3: "Ship before noon",
      },
    });

    expect(text).toBe(
      [
        "The user answered your question card:",
        "",
        "Which target should ship first?\nAnswer: macOS",
        "",
        "Which checks should run?\nAnswer: Lint, Tests",
        "",
        "Any release note?\nAnswer: Ship before noon",
      ].join("\n"),
    );
  });
});
