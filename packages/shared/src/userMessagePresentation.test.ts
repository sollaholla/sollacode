import { describe, expect, it } from "vite-plus/test";
import {
  ASK_FEWER_QUESTIONS_NOTE,
  formatUserInputResponseQuestion,
  IMAGE_ONLY_BOOTSTRAP_PROMPT,
  LEGACY_VIBE_WORKTREE_QUESTION_NOTE,
  parseUserInputResponseMessage,
  USER_INPUT_RESPONSE_PREFIX,
  userInputQuestionExcerpt,
  VIBE_WORKTREE_QUESTION_NOTE,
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

  it.each([VIBE_WORKTREE_QUESTION_NOTE, LEGACY_VIBE_WORKTREE_QUESTION_NOTE])(
    "strips the current and the stored Vibe Builder preference footer (%#)",
    (note) => {
      const text = `${USER_INPUT_RESPONSE_PREFIX}Ship it now?\nYes.\n\n${note}`;
      expect(parseUserInputResponseMessage(responseId, text)).toEqual({
        sections: [{ offset: 0, question: "Ship it now?", answer: "Yes." }],
        preferFewerQuestions: true,
      });
    },
  );

  it("tells Vibe Builders the OS temp dir is open for writes", () => {
    expect(VIBE_WORKTREE_QUESTION_NOTE).toContain("or a folder you create in the OS temp dir");
    expect(VIBE_WORKTREE_QUESTION_NOTE).not.toContain("Keep all writes in your worktree");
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

  it("quotes a legacy question followed by explanatory context on the same line", () => {
    const question =
      "May I include these files? The build requires them and the original list omitted them.";
    const text = `${USER_INPUT_RESPONSE_PREFIX}${question}\nInclude the files.`;
    expect(parseUserInputResponseMessage(responseId, text)?.sections).toEqual([
      { offset: 0, question, answer: "Include the files." },
    ]);
  });

  it("preserves multi-line questions and answer paragraphs in newly formatted responses", () => {
    const question = "Choose a deployment target\n\nBoth regions are available.";
    const answer = "Use the first region.\n\nIs the backup ready?\nKeep it until verification.";
    const text = `${USER_INPUT_RESPONSE_PREFIX}${formatUserInputResponseQuestion(question)}\n\n${answer}`;
    expect(parseUserInputResponseMessage(responseId, text)?.sections).toEqual([
      { offset: 0, question, answer },
    ]);
  });

  it("offers an ellipsized preview only for long questions", () => {
    expect(userInputQuestionExcerpt("Continue now?")).toBeNull();
    const excerpt = userInputQuestionExcerpt("Should I keep the current configuration? ".repeat(6));
    expect(excerpt?.endsWith("…")).toBe(true);
    expect(excerpt?.length).toBeLessThanOrEqual(110);
  });
});
