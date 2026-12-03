/**
 * A message another chat sent carries its sender as data (`senderThreadId`,
 * `senderThreadTitle`), and every client draws that as a chip. Agents still
 * open such messages by naming themselves ("From the terrain chat: …",
 * "Heads-up from the editor chat. …", "Ada, from the build chat on the
 * Windows PC. …"), because until 0.1.898 the receiving model was never told
 * who wrote. Clients hide that opening clause with `stripSenderIntroduction`
 * so the message reads naturally under its chip.
 *
 * Only a bounded clause at the very start is removed, and only when it ends
 * at punctuation: "Heads-up from the dev chat building your request: …"
 * keeps its words, because what follows the chat's name says something.
 */

/** "the open-world chat", "the Heist editor/tutorials chat (03632d33)", "the build chat on the Windows PC". */
const CHAT_NAME = String.raw`the (?:new )?[^\n.:;!?"]{1,60}? (?:chat|thread)(?: "[^"\n]{1,80}")?(?: \([^\n()]{1,160}\))?(?: on (?:the )?[^\n.:;!?(),]{1,40}?)?(?: \([^\n()]{1,160}\))?`;

/** Who a greeting names before the introduction: "Ada, from the …". */
const GREETING = String.raw`(?!(?:Thanks|Thank you|Okay|OK|Yes|No|Sure|Done|Great|Sorry|Also|Again|Update)\b)[A-Z][\w'-]{0,30}(?: [A-Z][\w'-]{0,30})?, `;

const INTRODUCTIONS: ReadonlyArray<{ readonly pattern: RegExp; readonly keep: string }> = [
  // "From the X chat: …", "From the X chat, re Y: …", "From the X chat. …"
  { pattern: new RegExp(String.raw`^From ${CHAT_NAME}\s*[:.,—–-]\s+`, "i"), keep: "" },
  // "Ada, from the X chat …. …", "Ada, this is the X chat, …"
  {
    pattern: new RegExp(String.raw`^${GREETING}(?:from|this is) ${CHAT_NAME}\s*[:.,—–-]\s+`),
    keep: "",
  },
  // "This is the X chat. …", "Hello from the new X chat (thread …). …"
  {
    pattern: new RegExp(
      String.raw`^(?:This is|Hello from|Hi from) ${CHAT_NAME}\s*[:.,—–-]\s+`,
      "i",
    ),
    keep: "",
  },
  // "Heads-up from the X chat. …" → "Heads-up. …", "FYI from the X chat: …" → "FYI: …"
  {
    pattern: new RegExp(
      String.raw`^(Heads-up|Heads up|FYI|Short FYI|Update|Quick note|A note|Note|Reply|Answer|Question|Request) from ${CHAT_NAME}(\s*[:.,—–-])`,
      "i",
    ),
    keep: "$1$2",
  },
];

/** Upper-cases the first letter when stripping left the message starting mid-sentence. */
const capitalizeFirst = (text: string): string => {
  const first = text.charAt(0);
  return first >= "a" && first <= "z" ? first.toUpperCase() + text.slice(1) : text;
};

/**
 * The message without its sender's self-introduction. Call it only for a
 * message that has a sender: a person's own text is never rewritten.
 */
export function stripSenderIntroduction(text: string): string {
  for (const { pattern, keep } of INTRODUCTIONS) {
    const match = pattern.exec(text);
    if (match === null) continue;
    const rest = text.slice(match[0].length);
    if (rest.trim().length === 0) return text;
    if (keep === "") return capitalizeFirst(rest);
    return `${match[0].replace(pattern, keep)} ${rest.trimStart()}`;
  }
  return text;
}

/**
 * Whether a message's sender is another chat, so its introduction may be
 * hidden. Texts the Messages bridge records under the agent's own chat
 * ("<name> · Messages") are from a person and stay as written.
 */
export function hasChatSender(message: {
  readonly senderThreadId?: string | null | undefined;
  readonly senderThreadTitle?: string | null | undefined;
}): boolean {
  if (message.senderThreadId === undefined || message.senderThreadId === null) return false;
  return !(message.senderThreadTitle ?? "").endsWith(" · Messages");
}
