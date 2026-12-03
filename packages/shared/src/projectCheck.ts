import { MessageId } from "@t3tools/contracts";

export const PROJECT_CHECK_MESSAGE_ID_PREFIX = "project-check:";

export function projectCheckMessageId(threadId: string, turnId: string): MessageId {
  return MessageId.make(`${PROJECT_CHECK_MESSAGE_ID_PREFIX}${threadId}:${turnId}`);
}

export function isProjectCheckMessageId(messageId: string): boolean {
  return messageId.startsWith(PROJECT_CHECK_MESSAGE_ID_PREFIX);
}
