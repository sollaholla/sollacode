export const IMAGE_ONLY_BOOTSTRAP_PROMPT =
  "[User attached one or more images without additional text. Respond using the conversation context and the attached image(s).]";

export const ASK_FEWER_QUESTIONS_NOTE =
  "(Please ask me fewer questions from here on. For minor choices, go with a sensible default and mention what you picked; only ask when you're truly blocked on something only I can decide.)";

export const USER_INPUT_RESPONSE_PREFIX = "Answering the question you asked:\n\n";
export const USER_INPUT_RESPONSE_ID_PREFIX = "user-input-response:";

export function visibleAttachmentMessageText(text: string, hasImage: boolean): string {
  return hasImage && text.trim() === IMAGE_ONLY_BOOTSTRAP_PROMPT ? "" : text;
}

/** Recognize the fallback transcript stored when a provider can no longer accept a structured answer. */
export function parseUserInputResponseMessage(messageId: string, text: string) {
  if (
    !messageId.startsWith(USER_INPUT_RESPONSE_ID_PREFIX) ||
    !text.startsWith(USER_INPUT_RESPONSE_PREFIX)
  ) {
    return null;
  }
  const body = text.slice(USER_INPUT_RESPONSE_PREFIX.length).trim();
  const preferenceFooter = `\n\n${ASK_FEWER_QUESTIONS_NOTE}`;
  const preferFewerQuestions = body.endsWith(preferenceFooter);
  const content = preferFewerQuestions ? body.slice(0, -preferenceFooter.length) : body;
  const sections: { offset: number; question: string | null; answer: string }[] = [];
  let offset = 0;
  for (const paragraph of content.split("\n\n")) {
    const lineBreak = paragraph.indexOf("\n");
    const firstLine = lineBreak > 0 ? paragraph.slice(0, lineBreak).trim() : "";
    const previous = sections.at(-1);
    if (firstLine.endsWith("?")) {
      sections.push({ offset, question: firstLine, answer: paragraph.slice(lineBreak + 1) });
    } else if (previous) {
      previous.answer += `\n\n${paragraph}`;
    } else {
      sections.push({ offset, question: null, answer: paragraph });
    }
    offset += paragraph.length + 2;
  }
  return { sections, preferFewerQuestions };
}
