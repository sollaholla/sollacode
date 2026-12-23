/**
 * Silence long enough to call what follows a new conversation.
 *
 * Half an hour is deliberately generous. A false boundary is worse than a
 * missed one: it tells the model to forget something the user still considers
 * live, and makes them repeat themselves. Someone genuinely returning after a
 * break is usually gone far longer than this.
 */
export const CONVERSATION_GAP_MS = 30 * 60 * 1_000;

const WHEN = new Intl.DateTimeFormat("en-US", {
  weekday: "long",
  month: "long",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

/**
 * What a model is told about earlier conversation it is given: when it ended,
 * and, once people would call it over, that nothing in it is a request now.
 * Without that, a request finished days ago reads like one just made.
 */
export function pastConversationNote(lastSaidAt: string | undefined, nowMs: number): string {
  const at = Date.parse(lastSaidAt ?? "");
  if (Number.isNaN(at)) return "";
  const when = `The last words in it are from ${WHEN.format(at)}.`;
  return nowMs - at < CONVERSATION_GAP_MS
    ? when
    : `${when} It is over: nothing asked in it is a request now unless the person asks again.`;
}
