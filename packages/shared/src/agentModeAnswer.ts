/**
 * How an answer Agent mode gave by itself is worded for the agent that asked.
 *
 * Every route an answer can take (a provider's question tool, or a chat message
 * when the tool can no longer take it) uses this wording, so a 30-second
 * default never reads like the person's own decision.
 */

/** How long Agent mode waits before answering a question for the person. */
export const AGENT_MODE_ANSWER_DELAY_MS = 30_000;

/** What Agent mode replies when a question marks no option as recommended. */
export const AGENT_FALLBACK_ANSWER = "Use the recommended answer";

const NOBODY_ANSWERED = `Nobody answered within ${AGENT_MODE_ANSWER_DELAY_MS / 1000} seconds`;

export const AUTOMATIC_ANSWER_WARNING =
  "This is not the person's decision. Don't treat it as approval for anything that can't be undone.";

/** Opens a chat message that carries automatic answers. */
export const AUTOMATIC_ANSWER_MESSAGE_HEADER = `${NOBODY_ANSWERED}, so Agent mode answered your question card. ${AUTOMATIC_ANSWER_WARNING}`;

const AGENT_MODE_ANSWER_COMMAND_ID_PREFIX = "server:agent-mode-answer:";

/** The id of the one command that answers `requestId` for the person. */
export const agentModeAnswerCommandId = (requestId: string) =>
  `${AGENT_MODE_ANSWER_COMMAND_ID_PREFIX}${requestId}`;

const choices = (answer: string | ReadonlyArray<string>): ReadonlyArray<string> =>
  typeof answer === "string" ? [answer] : answer;

const isFallback = (answer: string | ReadonlyArray<string>) =>
  choices(answer).every((choice) => choice === AGENT_FALLBACK_ANSWER);

/** One automatic answer as a full statement, for a provider's question tool. */
export function automaticAnswerText(answer: string | ReadonlyArray<string>): string {
  const outcome = isFallback(answer)
    ? `${NOBODY_ANSWERED} and no option was marked as recommended, so Agent mode replied: "${AGENT_FALLBACK_ANSWER}".`
    : `${NOBODY_ANSWERED}, so Agent mode chose the recommended option: ${choices(answer)
        .map((choice) => `"${choice}"`)
        .join(", ")}.`;
  return `${outcome} ${AUTOMATIC_ANSWER_WARNING}`;
}

/** One automatic answer as a line below {@link AUTOMATIC_ANSWER_MESSAGE_HEADER}. */
export function automaticAnswerLine(answer: string): string {
  return isFallback(answer)
    ? `Automatic reply (no option was marked as recommended): ${answer}`
    : `Automatic answer (the recommended option): ${answer}`;
}

/** Every automatic answer in a provider's answer map as a full statement. */
export function describeAutomaticAnswers(
  answers: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(answers).map(([questionId, answer]) => {
      if (typeof answer === "string") return [questionId, automaticAnswerText(answer)];
      if (!Array.isArray(answer)) return [questionId, answer];
      const labels = answer.filter((entry): entry is string => typeof entry === "string");
      return [questionId, labels.length > 0 ? automaticAnswerText(labels) : answer];
    }),
  );
}
