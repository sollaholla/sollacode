/**
 * The hidden activity recording that the person deleted a message for good.
 * Projections drop the message when they see it, clients drop it from the
 * chat, and the server's MessageEraseReactor scrubs every stored copy.
 */
export const MESSAGE_ERASED_ACTIVITY_KIND = "message.erased";

/** One per message, so deleting it twice records it once. */
export const messageErasedActivityId = (messageId: string): string => `message-erased:${messageId}`;

/** The message an erase activity names, or null when the payload holds none. */
export function erasedMessageId(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const messageId = (payload as Record<string, unknown>).messageId;
  return typeof messageId === "string" && messageId.length > 0 ? messageId : null;
}
