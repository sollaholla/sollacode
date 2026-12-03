export type ActiveComposerTextTarget =
  | { readonly kind: "blocked" }
  | {
      readonly kind: "pending-user-input";
      readonly questionId: string;
      readonly currentText: string;
    }
  | { readonly kind: "draft"; readonly currentText: string };

/**
 * Resolves whether composer text insertions (quotes, replies, @mentions,
 * diagnostics, stash restores, type-anywhere) should write into an active
 * pending user input's custom answer field (Waiting for approval, Waiting on
 * you, Action approval, Credential request, Contact change, Ask-user-question)
 * or into the underlying thread draft prompt.
 */
export function resolveActiveComposerTextTarget(input: {
  readonly isApprovalState: boolean;
  readonly activePendingQuestionId: string | null;
  readonly pendingUserInputCount: number;
  readonly pendingCustomAnswer: string;
  readonly draftPrompt: string;
  readonly editorText?: string | null;
}): ActiveComposerTextTarget {
  if (input.isApprovalState) {
    return { kind: "blocked" };
  }
  if (input.pendingUserInputCount > 0) {
    if (input.activePendingQuestionId === null) {
      return { kind: "blocked" };
    }
    return {
      kind: "pending-user-input",
      questionId: input.activePendingQuestionId,
      currentText: input.editorText ?? input.pendingCustomAnswer,
    };
  }
  return {
    kind: "draft",
    currentText: input.editorText ?? input.draftPrompt,
  };
}
