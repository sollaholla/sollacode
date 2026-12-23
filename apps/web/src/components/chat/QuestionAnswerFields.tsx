import { type UserInputQuestion } from "@t3tools/contracts";
import { useId } from "react";

import { cn } from "~/lib/utils";
import {
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "../../pendingUserInput";
import { RedactedInlineText } from "../settings/RedactedSensitiveText";
import { Textarea } from "../ui/textarea";
import { VIBE_TEXTAREA_CLASS } from "../vibe/vibeFieldStyles";

/**
 * A question card's questions as plain form fields: each one's options and a
 * box for the person's own words. For cards answered in place, outside the
 * composer. The caller owns the form, the drafts and the send button.
 */
export function QuestionAnswerFields({
  questions,
  drafts,
  onDraftChange,
  disabled = false,
  readOnly = false,
}: {
  readonly questions: ReadonlyArray<UserInputQuestion>;
  readonly drafts: Readonly<Record<string, PendingUserInputDraftAnswer>>;
  readonly onDraftChange: (questionId: string, draft: PendingUserInputDraftAnswer) => void;
  readonly disabled?: boolean;
  /** Shows the questions only, for a card that is answered elsewhere. */
  readonly readOnly?: boolean;
}) {
  const optionGroupId = useId();
  return questions.map((question) => {
    const draft = drafts[question.id];
    const selected = new Set(draft?.selectedOptionLabels ?? []);
    const custom = draft?.customAnswer ?? "";
    return (
      <fieldset key={question.id} className="flex min-w-0 flex-col gap-1.5" disabled={disabled}>
        <legend className="mb-1 text-xs font-medium text-muted-foreground">
          <RedactedInlineText text={question.header} />
        </legend>
        <p className="whitespace-pre-wrap wrap-anywhere text-foreground">
          <RedactedInlineText text={question.question} />
        </p>
        {!readOnly && question.options.length > 0 ? (
          <div className="flex flex-col gap-1">
            {question.options.map((option) => (
              <label
                key={option.label}
                className={cn(
                  "flex cursor-pointer items-start gap-2 rounded-md border px-2.5 py-1.5",
                  selected.has(option.label)
                    ? "border-primary/50 bg-primary/8"
                    : "border-border/70 hover:bg-muted/50",
                )}
              >
                <input
                  type={question.multiSelect ? "checkbox" : "radio"}
                  name={`${optionGroupId}-${question.id}`}
                  className="mt-0.5 shrink-0 accent-primary"
                  checked={selected.has(option.label) && custom.trim().length === 0}
                  onChange={() =>
                    onDraftChange(
                      question.id,
                      togglePendingUserInputOptionSelection(question, draft, option.label),
                    )
                  }
                />
                <span className="flex min-w-0 flex-col">
                  <span className="wrap-anywhere text-foreground">
                    <RedactedInlineText text={option.label} />
                  </span>
                  {option.description ? (
                    <span className="wrap-anywhere text-xs text-muted-foreground">
                      <RedactedInlineText text={option.description} />
                    </span>
                  ) : null}
                </span>
              </label>
            ))}
          </div>
        ) : null}
        {readOnly ? null : (
          <Textarea
            size="sm"
            rows={2}
            value={custom}
            aria-label={
              question.options.length > 0
                ? `Or type an answer to: ${question.header}`
                : `Answer to: ${question.header}`
            }
            placeholder={question.options.length > 0 ? "Or type your own answer…" : "Your answer…"}
            textareaClassName={VIBE_TEXTAREA_CLASS}
            onChange={(event) =>
              onDraftChange(question.id, setPendingUserInputCustomAnswer(draft, event.target.value))
            }
          />
        )}
      </fieldset>
    );
  });
}
