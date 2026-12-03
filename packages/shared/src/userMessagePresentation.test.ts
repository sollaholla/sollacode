import { describe, expect, it } from "vite-plus/test";
import {
  ASK_FEWER_QUESTIONS_NOTE,
  IMAGE_ONLY_BOOTSTRAP_PROMPT,
  parseUserInputResponseMessage,
  USER_INPUT_RESPONSE_PREFIX,
  visibleAttachmentMessageText,
} from "./userMessagePresentation.ts";

describe("image-only messages", () => {
  it("hides the provider prompt only when an image is attached", () => {
    expect(visibleAttachmentMessageText(IMAGE_ONLY_BOOTSTRAP_PROMPT, true)).toBe("");
    expect(visibleAttachmentMessageText(IMAGE_ONLY_BOOTSTRAP_PROMPT, false)).toBe(
      IMAGE_ONLY_BOOTSTRAP_PROMPT,
    );
    expect(visibleAttachmentMessageText("Screenshot of the issue", true)).toBe(
      "Screenshot of the issue",
    );
  });
});

describe("question responses delivered as messages", () => {
  const responseId = "user-input-response:question-1";

  it("separates the original question, answer and preference", () => {
    const text = `${USER_INPUT_RESPONSE_PREFIX}Do you want to hide the placeholder?\nYes, hide it.\n\n${ASK_FEWER_QUESTIONS_NOTE}`;
    expect(parseUserInputResponseMessage(responseId, text)).toEqual({
      sections: [
        { offset: 0, question: "Do you want to hide the placeholder?", answer: "Yes, hide it." },
      ],
      preferFewerQuestions: true,
    });
    expect(parseUserInputResponseMessage("ordinary-message", text)).toBeNull();
  });

  it("retains multi-paragraph answers and other responses", () => {
    const text = `${USER_INPUT_RESPONSE_PREFIX}Which option?\nUse the first option.\n\nKeep the existing layout.\n\nContinue now?\nYes.`;
    expect(parseUserInputResponseMessage(responseId, text)).toEqual({
      sections: [
        {
          offset: 0,
          question: "Which option?",
          answer: "Use the first option.\n\nKeep the existing layout.",
        },
        { offset: 64, question: "Continue now?", answer: "Yes." },
      ],
      preferFewerQuestions: false,
    });
  });
});
