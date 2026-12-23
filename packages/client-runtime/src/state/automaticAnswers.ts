/**
 * Question cards Agent mode answered by itself, as the chat shows them:
 * what was asked, what was chosen, and whether the person has since sent their
 * own answer.
 */
import type { OrchestrationThreadActivity, UserInputQuestion } from "@t3tools/contracts";
import { formatAnswerValue } from "@t3tools/shared/userQuestionPrompt";

import { parseUserInputQuestions } from "./threadActivity.ts";
import { notificationDisplayText } from "./threadNotifications.ts";

const AUTOMATIC_ANSWER_ACTIVITY_KIND = "user-input.auto-answered";
export const ANSWER_CHANGED_ACTIVITY_KIND = "user-input.answer-changed";
export const AUTOMATIC_ANSWER_LABEL = "Answered automatically";

export interface AutomaticAnswer {
  readonly requestId: string;
  /** What was asked and chosen, as plain text. `question` is empty when it was not kept. */
  readonly answered: ReadonlyArray<{
    readonly id: string;
    readonly question: string;
    readonly answer: string;
  }>;
  /** The questions as asked, or null when this answer can't be changed from the chat. */
  readonly questions: ReadonlyArray<UserInputQuestion> | null;
  /** The person has sent their own answer since. */
  readonly changed: boolean;
}

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;

const requestIdOf = (activity: Pick<OrchestrationThreadActivity, "payload">): string | null => {
  const requestId = record(activity.payload)?.requestId;
  return typeof requestId === "string" && requestId.length > 0 ? requestId : null;
};

const displayText = (value: unknown) =>
  typeof value === "string" ? notificationDisplayText(value) : "";

/** Reads the record of an automatic answer, or null for any other activity. */
export function parseAutomaticAnswer(
  activity: Pick<OrchestrationThreadActivity, "kind" | "payload">,
): AutomaticAnswer | null {
  const requestId = requestIdOf(activity);
  if (activity.kind !== AUTOMATIC_ANSWER_ACTIVITY_KIND || requestId === null) return null;
  const payload = record(activity.payload);
  const answers = record(payload?.answers);
  // Records from before the card was kept hold only the chosen words.
  const questions = answers ? parseUserInputQuestions(payload) : null;
  const answered =
    questions && answers
      ? questions.map(({ id, question }) => ({
          id,
          question: displayText(question),
          answer: displayText(formatAnswerValue(answers[id])),
        }))
      : [
          {
            id: requestId,
            question: displayText(payload?.question),
            answer: displayText(payload?.detail),
          },
        ];
  return { requestId, answered, questions, changed: false };
}

/** The cards whose automatic answer the person has changed. */
export function changedAnswerRequestIds(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): ReadonlySet<string> {
  const changed = new Set<string>();
  for (const activity of activities) {
    if (activity.kind !== ANSWER_CHANGED_ACTIVITY_KIND) continue;
    const requestId = requestIdOf(activity);
    if (requestId !== null) changed.add(requestId);
  }
  return changed;
}
