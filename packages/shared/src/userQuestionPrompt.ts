import type { UserInputQuestion } from "@t3tools/contracts";

export {
  isStaleUserInputFailureDetail,
  STALE_USER_INPUT_FAILURE_DETAILS,
} from "./pendingRequests.ts";

/**
 * Durable user-question cards raised through Solla's host `ask_user_question`
 * MCP fallback tool when a provider lacks a native structured question tool.
 */
export const USER_QUESTION_REQUEST_ID_PREFIX = "user-question:";
export const USER_QUESTION_RESPONSE_MESSAGE_ID_PREFIX = "user-question-response:";

export function isUserQuestionRequestId(requestId: string): boolean {
  return requestId.startsWith(USER_QUESTION_REQUEST_ID_PREFIX);
}

export function isUserQuestionResponseMessageId(messageId: string): boolean {
  return messageId.startsWith(USER_QUESTION_RESPONSE_MESSAGE_ID_PREFIX);
}

function formatAnswerValue(value: unknown): string {
  if (typeof value === "string") {
    return value.trim();
  }
  if (Array.isArray(value)) {
    return value
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
      .join(", ");
  }
  if (value !== null && typeof value === "object" && "answers" in value) {
    const nested = (value as { readonly answers?: unknown }).answers;
    if (Array.isArray(nested)) {
      return formatAnswerValue(nested);
    }
  }
  if (value === null || value === undefined) {
    return "";
  }
  return JSON.stringify(value);
}

/**
 * Formats the user's answers to an `ask_user_question` card into the follow-up
 * turn message delivered back to the agent.
 */
export function formatUserQuestionContinuationMessage(input: {
  readonly questions: ReadonlyArray<UserInputQuestion> | null;
  readonly answers: Readonly<Record<string, unknown>>;
}): string {
  const rendered: string[] = [];
  const usedKeys = new Set<string>();

  if (input.questions && input.questions.length > 0) {
    for (const question of input.questions) {
      usedKeys.add(question.id);
      const formatted = formatAnswerValue(input.answers[question.id]);
      if (formatted.length === 0) continue;
      const prompt = question.question.trim();
      rendered.push(prompt.length > 0 ? `${prompt}\nAnswer: ${formatted}` : formatted);
    }
  }

  for (const [key, value] of Object.entries(input.answers)) {
    if (usedKeys.has(key)) continue;
    const formatted = formatAnswerValue(value);
    if (formatted.length === 0) continue;
    const label = key.trim();
    rendered.push(label.length > 0 ? `${label}\nAnswer: ${formatted}` : formatted);
  }

  const body = rendered.length > 0 ? rendered.join("\n\n") : "(no answer was recorded)";
  return `The user answered your question card:\n\n${body}`;
}
