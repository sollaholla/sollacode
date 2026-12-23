import { formatQuoteBlock, truncateReplyQuote } from "./composerQuote.ts";

export const IMAGE_ONLY_BOOTSTRAP_PROMPT =
  "[User attached one or more images without additional text. Respond using the conversation context and the attached image(s).]";

export const ASK_FEWER_QUESTIONS_NOTE =
  "(Please ask me fewer questions from here on. For minor choices, go with a sensible default and mention what you picked; only ask when you're truly blocked on something only I can decide.)";

// A native answer can resume a running Builder without another provider turn.
export const VIBE_WORKTREE_QUESTION_NOTE =
  "(Ask fewer questions. Choose sensible defaults and mention them. If generated exports are missing, check already permitted inputs in the same project's main checkout read-only before asking me to stage or authorize them. Keep writes in your worktree or a folder you create in the OS temp dir, and leave peer worktrees alone. Respect restrictions and mandatory approvals. If safe alternatives fail, ask once for the specific access or decision you need.)";

/** The footer before the OS temp dir was allowed. Stored answers and older clients still carry it. */
export const LEGACY_VIBE_WORKTREE_QUESTION_NOTE =
  "(Ask fewer questions. Choose sensible defaults and mention them. If generated exports are missing, check already permitted inputs in the same project's main checkout read-only before asking me to stage or authorize them. Keep all writes in your worktree and leave peer worktrees alone. Respect restrictions and mandatory approvals. If safe alternatives fail, ask once for the specific access or decision you need.)";

/** Every footer an answer may end with, newest first. */
export const QUESTION_PREFERENCE_NOTES = [
  VIBE_WORKTREE_QUESTION_NOTE,
  LEGACY_VIBE_WORKTREE_QUESTION_NOTE,
  ASK_FEWER_QUESTIONS_NOTE,
] as const;

/**
 * Splits the "Ask fewer questions" footer from one card answer. It is appended
 * to a typed or single choice, and is the last entry of a multi-select answer.
 */
export function splitQuestionPreference(answer: unknown): {
  readonly answer: unknown;
  readonly note: string | null;
} {
  for (const note of QUESTION_PREFERENCE_NOTES) {
    if (Array.isArray(answer) && answer.length > 1 && answer.at(-1) === note) {
      return { answer: answer.slice(0, -1), note };
    }
    const suffix = `\n\n${note}`;
    if (typeof answer === "string" && answer.endsWith(suffix)) {
      return { answer: answer.slice(0, -suffix.length), note };
    }
  }
  return { answer, note: null };
}

export const USER_INPUT_RESPONSE_PREFIX = "Answering the question you asked:\n\n";
/** Opens the message that replaces an answer Agent mode gave by itself. */
export const CHANGED_ANSWER_PREFIX =
  "My own answer to the question you asked. It replaces the one Agent mode gave automatically, so correct anything you did because of that one:\n\n";
export const USER_INPUT_RESPONSE_ID_PREFIX = "user-input-response:";
const USER_INPUT_QUESTION_PREFIX = "> Question:\n";

export function formatUserInputResponseQuestion(question: string): string {
  return USER_INPUT_QUESTION_PREFIX + formatQuoteBlock(question);
}

export function userInputQuestionExcerpt(question: string): string | null {
  const singleLine = question.replace(/\s+/g, " ").trim();
  const excerpt = truncateReplyQuote(singleLine, 110);
  return excerpt === singleLine ? null : excerpt.slice(0, -3) + "…";
}

export function visibleAttachmentMessageText(text: string, hasImage: boolean): string {
  return hasImage && text.trim() === IMAGE_ONLY_BOOTSTRAP_PROMPT ? "" : text;
}

/** Recognize the fallback transcript stored when a provider can no longer accept a structured answer. */
export function parseUserInputResponseMessage(messageId: string, text: string) {
  if (!messageId.startsWith(USER_INPUT_RESPONSE_ID_PREFIX)) return null;
  const prefix = [USER_INPUT_RESPONSE_PREFIX, CHANGED_ANSWER_PREFIX].find((candidate) =>
    text.startsWith(candidate),
  );
  if (prefix === undefined) return null;
  const body = text.slice(prefix.length).trim();
  const preferenceFooter = QUESTION_PREFERENCE_NOTES.map((note) => `\n\n${note}`).find((footer) =>
    body.endsWith(footer),
  );
  const preferFewerQuestions = preferenceFooter !== undefined;
  const content = preferenceFooter ? body.slice(0, -preferenceFooter.length) : body;
  const sections: { offset: number; question: string | null; answer: string }[] = [];
  const paragraphs = content.split("\n\n");
  const hasQuotedQuestions = paragraphs.some((paragraph) =>
    paragraph.startsWith(USER_INPUT_QUESTION_PREFIX),
  );
  let offset = 0;
  for (const paragraph of paragraphs) {
    const lineBreak = paragraph.indexOf("\n");
    const firstLine = lineBreak > 0 ? paragraph.slice(0, lineBreak).trim() : "";
    const previous = sections.at(-1);
    if (paragraph.startsWith(USER_INPUT_QUESTION_PREFIX)) {
      const question = paragraph.slice(USER_INPUT_QUESTION_PREFIX.length).replace(/^> ?/gm, "");
      sections.push({ offset, question, answer: "" });
    } else if (!hasQuotedQuestions && /\?(?:\s|$)/.test(firstLine)) {
      sections.push({ offset, question: firstLine, answer: paragraph.slice(lineBreak + 1) });
    } else if (previous) {
      previous.answer = previous.answer ? `${previous.answer}\n\n${paragraph}` : paragraph;
    } else {
      sections.push({ offset, question: null, answer: paragraph });
    }
    offset += paragraph.length + 2;
  }
  return { sections, preferFewerQuestions };
}
