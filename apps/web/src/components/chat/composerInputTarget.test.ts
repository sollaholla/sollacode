import { describe, expect, it } from "vite-plus/test";

import { resolveActiveComposerTextTarget } from "./composerInputTarget";

describe("resolveActiveComposerTextTarget", () => {
  it("routes fills to the active pending user input custom answer across all custom-input cards", () => {
    expect(
      resolveActiveComposerTextTarget({
        isApprovalState: false,
        activePendingQuestionId: "t3_response_approval",
        pendingUserInputCount: 1,
        pendingCustomAnswer: "Keep as is",
        draftPrompt: "unrelated underlying draft",
        editorText: "Keep as is",
      }),
    ).toEqual({
      kind: "pending-user-input",
      questionId: "t3_response_approval",
      currentText: "Keep as is",
    });

    // Collapsed mobile composer has no mounted editor yet; falls back to pendingCustomAnswer.
    expect(
      resolveActiveComposerTextTarget({
        isApprovalState: false,
        activePendingQuestionId: "t3_action_approval",
        pendingUserInputCount: 1,
        pendingCustomAnswer: "Draft correction",
        draftPrompt: "unrelated underlying draft",
        editorText: null,
      }),
    ).toEqual({
      kind: "pending-user-input",
      questionId: "t3_action_approval",
      currentText: "Draft correction",
    });
  });

  it("blocks text fills when a tool permission approval (no text input) is active", () => {
    expect(
      resolveActiveComposerTextTarget({
        isApprovalState: true,
        activePendingQuestionId: "t3_response_approval",
        pendingUserInputCount: 1,
        pendingCustomAnswer: "",
        draftPrompt: "draft",
        editorText: "",
      }),
    ).toEqual({ kind: "blocked" });

    expect(
      resolveActiveComposerTextTarget({
        isApprovalState: false,
        activePendingQuestionId: null,
        pendingUserInputCount: 1,
        pendingCustomAnswer: "",
        draftPrompt: "draft",
        editorText: "",
      }),
    ).toEqual({ kind: "blocked" });
  });

  it("routes fills to the thread draft prompt when no custom-input card is active", () => {
    expect(
      resolveActiveComposerTextTarget({
        isApprovalState: false,
        activePendingQuestionId: null,
        pendingUserInputCount: 0,
        pendingCustomAnswer: "",
        draftPrompt: "stored draft",
        editorText: "live draft",
      }),
    ).toEqual({
      kind: "draft",
      currentText: "live draft",
    });

    expect(
      resolveActiveComposerTextTarget({
        isApprovalState: false,
        activePendingQuestionId: null,
        pendingUserInputCount: 0,
        pendingCustomAnswer: "",
        draftPrompt: "stored draft",
        editorText: null,
      }),
    ).toEqual({
      kind: "draft",
      currentText: "stored draft",
    });
  });
});
