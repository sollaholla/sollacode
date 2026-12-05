import { parseRemoteThreadId } from "@t3tools/shared/relayedEnvironments";
import { hasChatSender } from "@t3tools/shared/senderIntroduction";

/**
 * How the receiving chat reaches the sender. Its answer lands in its own chat,
 * which the sender only reads back while a waiting `ask` is still open (at
 * most two minutes: MAX_WAIT_MS in the consult toolkit). Chats that were told
 * nothing assumed the sender saw their work, and the result never arrived.
 */
function replyHint(senderThreadId: string): string {
  const remote = parseRemoteThreadId(senderThreadId);
  const consult = remote
    ? `\`workspace_consult\` (action \`ask\`, threadId \`${remote.threadId}\`, environmentId \`${remote.environmentId}\`, waitMs 0)`
    : `\`workspace_consult\` (action \`ask\`, threadId \`${senderThreadId}\`, waitMs 0)`;
  const family = remote
    ? ""
    : ", or, if it is your main chat or a side chat of the same main chat, `thread_collaboration` (action `message_related_chat`)";
  return `It does not reliably see what you only write in your own chat (only if a reply lands before its short wait expires). Whenever it needs an answer, send your reply back to it with ${consult}${family} — waitMs 0 delivers your reply straight to it whether it is still waiting or already moved on. Replying is up to you: do it when that chat should be told.`;
}

/**
 * The text a provider receives for one message: for a message another chat
 * sent, a line naming that chat above it, so the model knows who is writing
 * and the sender never has to introduce itself ("From the X chat: …"). Only
 * the provider reads the line. The stored message keeps the text as sent, and
 * clients draw the sender from `senderThreadId`/`senderThreadTitle`.
 *
 * Texts the Messages bridge records under the receiving chat itself are a
 * person writing, and their prompt already says who.
 */
export function providerTextOf(
  message: {
    readonly text: string;
    readonly senderThreadId?: string | null | undefined;
    readonly senderThreadTitle?: string | null | undefined;
  },
  receivingThreadId: string,
): string {
  const senderThreadId = message.senderThreadId;
  if (!hasChatSender(message) || !senderThreadId || senderThreadId === receivingThreadId) {
    return message.text;
  }
  const title = message.senderThreadTitle?.trim();
  const name = title === undefined || title.length === 0 ? "another chat" : `"${title}"`;
  return `[Sent by ${name} (thread ${senderThreadId}), another chat, not the person. ${replyHint(senderThreadId)}]\n\n${message.text}`;
}

/**
 * The provider text for several messages delivered as one turn, or undefined
 * when none of them has a chat sender (the plain text is then exactly what
 * the provider gets).
 */
export function providerTextOfMessages(
  messages: ReadonlyArray<Parameters<typeof providerTextOf>[0]>,
  receivingThreadId: string,
): string | undefined {
  const texts = messages.map((message) => providerTextOf(message, receivingThreadId));
  if (texts.every((text, index) => text === messages[index]!.text)) return undefined;
  return texts.join("\n\n");
}
