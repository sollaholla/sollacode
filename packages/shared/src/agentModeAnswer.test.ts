import { describe, expect, it } from "vite-plus/test";
import {
  AGENT_FALLBACK_ANSWER,
  AUTOMATIC_ANSWER_MESSAGE_HEADER,
  automaticAnswerLine,
  automaticAnswerText,
} from "./agentModeAnswer.ts";
import { agentModeAnswersForRequest } from "./agentMode.ts";
import { automaticMessageChip } from "./automaticMessages.ts";
import {
  CHANGED_ANSWER_PREFIX,
  formatUserInputResponseQuestion,
  parseUserInputResponseMessage,
} from "./userMessagePresentation.ts";
import {
  formatUserQuestionContinuationMessage,
  isPersonOnlyQuestionRequestId,
  isUserQuestionRequestId,
  PERSON_ONLY_QUESTION_REQUEST_ID_PREFIX,
} from "./userQuestionPrompt.ts";

const question = {
  id: "target",
  header: "Target",
  question: "Which target ships first?",
  options: [
    { label: "Staging (Recommended)", description: "" },
    { label: "Production", description: "" },
  ],
  multiSelect: false,
};

describe("automatic answer wording", () => {
  it("says nobody answered, which option was chosen, and that it is no approval", () => {
    expect(automaticAnswerText("Staging (Recommended)")).toBe(
      "Nobody answered within 30 seconds, so Agent mode chose the recommended option: \"Staging (Recommended)\". This is not the person's decision. Don't treat it as approval for anything that can't be undone.",
    );
    expect(automaticAnswerText(["Lint", "Tests"])).toContain('"Lint", "Tests"');
  });

  it("does not claim a recommended option when none was marked", () => {
    const text = automaticAnswerText(AGENT_FALLBACK_ANSWER);
    expect(text).toContain("no option was marked as recommended");
    expect(text).not.toContain("chose the recommended option");
    expect(automaticAnswerLine(AGENT_FALLBACK_ANSWER)).toContain(
      "no option was marked as recommended",
    );
  });

  it("gives a question card's agent a different message than a person's answer does", () => {
    const answers = { target: "Staging (Recommended)" };
    const typed = formatUserQuestionContinuationMessage({ questions: [question], answers });
    const automatic = formatUserQuestionContinuationMessage({
      questions: [question],
      answers,
      automatic: true,
    });
    expect(typed).toContain("The user answered");
    expect(automatic).toBe(
      `${AUTOMATIC_ANSWER_MESSAGE_HEADER}\n\nWhich target ships first?\nAutomatic answer (the recommended option): Staging (Recommended)`,
    );
  });

  it("labels an automatic answer's message on either delivery route", () => {
    for (const id of ["user-question-response:user-question:1", "user-input-response:request-1"]) {
      expect(
        automaticMessageChip({ id, text: `${AUTOMATIC_ANSWER_MESSAGE_HEADER}\n\nBody` }),
      ).toEqual({ kind: "question-answer", label: "Answered automatically" });
    }
    // The person typing the same words is still the person.
    expect(
      automaticMessageChip({ id: "m-1", text: `${AUTOMATIC_ANSWER_MESSAGE_HEADER}\n\nBody` }),
    ).toBeNull();
  });
});

describe("changed answers", () => {
  it("reads as the person's own reply, question by question", () => {
    const text = `${CHANGED_ANSWER_PREFIX}${formatUserInputResponseQuestion("Which target?")}\n\nProduction`;
    expect(parseUserInputResponseMessage("user-input-response:request-1:change:9", text)).toEqual({
      preferFewerQuestions: false,
      sections: [{ offset: 0, question: "Which target?", answer: "Production" }],
    });
    expect(automaticMessageChip({ id: "user-input-response:request-1:change:9", text })).toBeNull();
  });
});

describe("person-only questions", () => {
  it("are question cards Agent mode has no answer for", () => {
    const personOnly = `${PERSON_ONLY_QUESTION_REQUEST_ID_PREFIX}1`;
    expect(isUserQuestionRequestId(personOnly)).toBe(true);
    expect(isPersonOnlyQuestionRequestId(personOnly)).toBe(true);
    expect(isPersonOnlyQuestionRequestId("user-question:1")).toBe(false);
    expect(agentModeAnswersForRequest({ requestId: personOnly, questions: [question] })).toBeNull();
    expect(
      agentModeAnswersForRequest({ requestId: "user-question:1", questions: [question] }),
    ).toEqual({ requestId: "user-question:1", answers: { target: "Staging (Recommended)" } });
  });
});
