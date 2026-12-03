import type { OrchestrationMessageReplyTo } from "@t3tools/contracts";

interface ReplyLike {
  readonly id: string;
  readonly replyTo?: OrchestrationMessageReplyTo | undefined;
}

/**
 * The agent replies posted to each of the person's messages (with
 * reply_to_message), oldest first, by the message they answer.
 */
export function repliesByMessageId<Message extends ReplyLike>(
  messages: ReadonlyArray<Message>,
): ReadonlyMap<string, ReadonlyArray<Message>> {
  const byTarget = new Map<string, Message[]>();
  for (const message of messages) {
    const target = message.replyTo?.messageId;
    if (target === undefined) continue;
    const replies = byTarget.get(target);
    if (replies === undefined) byTarget.set(target, [message]);
    else replies.push(message);
  }
  return byTarget;
}

/** Which replies exist, cheaply: replies are posted whole and never stream. */
export function repliesSignature(messages: ReadonlyArray<ReplyLike>): string {
  let signature = "";
  for (const message of messages) {
    if (message.replyTo !== undefined) signature += `${message.id}>${message.replyTo.messageId};`;
  }
  return signature;
}

/** "1 reply", "3 replies". */
export function replyCountLabel(count: number): string {
  return count === 1 ? "1 reply" : `${String(count)} replies`;
}
