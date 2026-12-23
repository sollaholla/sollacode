import type { UserInputQuestion } from "@t3tools/contracts";
import { AUTOMATIC_ANSWER_MESSAGE_HEADER, automaticAnswerLine } from "./agentModeAnswer.ts";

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

/**
 * A question card only the person may answer: Agent mode, other chats and
 * newer turns all leave it open. The mark lives in the id so every place that
 * sees a request, including a database query, can tell without its payload.
 */
export const PERSON_ONLY_QUESTION_REQUEST_ID_PREFIX = `${USER_QUESTION_REQUEST_ID_PREFIX}person-only:`;

export function isPersonOnlyQuestionRequestId(requestId: string): boolean {
  return requestId.startsWith(PERSON_ONLY_QUESTION_REQUEST_ID_PREFIX);
}

export function isUserQuestionResponseMessageId(messageId: string): boolean {
  return messageId.startsWith(USER_QUESTION_RESPONSE_MESSAGE_ID_PREFIX);
}

export function formatAnswerValue(value: unknown): string {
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
 * turn message delivered back to the agent. `automatic` answers came from Agent
 * mode, and the message says so instead of crediting the person.
 */
export function formatUserQuestionContinuationMessage(input: {
  readonly questions: ReadonlyArray<UserInputQuestion> | null;
  readonly answers: Readonly<Record<string, unknown>>;
  readonly automatic?: boolean;
}): string {
  const answerLine = (answer: string) =>
    input.automatic ? automaticAnswerLine(answer) : `Answer: ${answer}`;
  const rendered: string[] = [];
  const usedKeys = new Set<string>();

  if (input.questions && input.questions.length > 0) {
    for (const question of input.questions) {
      usedKeys.add(question.id);
      const formatted = formatAnswerValue(input.answers[question.id]);
      if (formatted.length === 0) continue;
      const prompt = question.question.trim();
      rendered.push(prompt.length > 0 ? `${prompt}\n${answerLine(formatted)}` : formatted);
    }
  }

  for (const [key, value] of Object.entries(input.answers)) {
    if (usedKeys.has(key)) continue;
    const formatted = formatAnswerValue(value);
    if (formatted.length === 0) continue;
    const label = key.trim();
    rendered.push(label.length > 0 ? `${label}\n${answerLine(formatted)}` : formatted);
  }

  const body = rendered.length > 0 ? rendered.join("\n\n") : "(no answer was recorded)";
  const header = input.automatic
    ? AUTOMATIC_ANSWER_MESSAGE_HEADER
    : "The user answered your question card:";
  return `${header}\n\n${body}`;
}
